import type { GrantRepo } from '../db/grants.repo'
import type { ConsumersRepo } from '../db/consumers.repo'
import type { SystemsRepo } from '../db/systems.repo'
import type { ModelCatalogRepo } from '../db/modelCatalog.repo'
import type { AuditRepo } from '../db/audit.repo'
import { grantPresence } from './routeGrantService'

/**
 * ConsistencyChecker 需读路由名单 + 幂等增删。与同步服务共用 grantPresence 判定期望态，
 * 保证"该不该在名单里"口径一致。用端口隔离便于测试注入 stub。
 */
export interface ConsistencyCheckerConsolePort {
  getRouteAllowList(routeName: string): Promise<string[]>
  addToRouteAllow(routeName: string, consumerName: string): Promise<void>
  removeFromRouteAllow(routeName: string, consumerName: string): Promise<void>
}

export interface ConsistencyCheckerDeps {
  grants: GrantRepo
  consumers: ConsumersRepo
  systems: SystemsRepo
  modelCatalog: ModelCatalogRepo
  console: ConsistencyCheckerConsolePort
  audit: AuditRepo
  clock: () => string
}

/**
 * 漂移类型：
 *  - missing_in_higress —— 本地期望 present，网关名单缺失 → 自动补写；
 *  - stale_in_higress   —— 网关名单含"本系统已知消费者"，但本地已非 present（撤销/到期/停用）→ 自动移除；
 *  - orphan_in_higress  —— 网关名单含本地不认识的身份 → 仅告警，绝不删除（可能是运维手工/内置消费者）。
 */
export type DriftType = 'missing_in_higress' | 'stale_in_higress' | 'orphan_in_higress'

export interface Drift {
  type: DriftType
  routeName: string
  consumerName: string
  /** 仅 missing_in_higress 有值（stale/orphan 无待补的本地行）。 */
  grantId?: number
  /** repaired = 已自动修复网关名单；alerted = 仅告警待人工介入。 */
  action: 'repaired' | 'alerted'
}

export interface ConsistencyCheckResult {
  checkedRoutes: number
  checkedGrants: number
  drifts: Drift[]
  repaired: number
}

const ACTOR = 'system-consistency-checker'

/** 单条受管路由的期望态：应在名单中的名字（present）、暂不处理的名字（defer，同步在途）。 */
interface RouteExpectation {
  present: Map<string, number> // consumerName → 任一 grantId（供漂移明细引用）
  defer: Set<string>
}

/**
 * 一致性巡检（方案§5）：扫描全部受管模型路由（含当前授权数为零的路由），以 DB 期望态对账网关实际名单。
 *
 * 修复策略：
 *  - present 但网关缺失 → 补写（可用性故障，必须自愈）；
 *  - 网关残留但属"本系统已知消费者"且本地已非 present → 移除（明确归属，安全）；
 *  - 网关残留且本地不认识该身份 → 仅告警，不按名称前缀批量删除（避免切断真实流量）；
 *  - defer（消费者身份尚未开通同步）→ 既不补写也不移除，交统一同步服务处理，避免与在途同步打架。
 *
 * 单路由读失败不中断整轮（记入审计 routeErrors，下轮重试）；单条补写失败降级为告警。
 */
export class ConsistencyChecker {
  constructor(private deps: ConsistencyCheckerDeps) {}

  async check(): Promise<ConsistencyCheckResult> {
    const { grants, consumers, systems, modelCatalog, console, audit, clock } = this.deps
    const now = clock()
    const rows = grants.listAllWithRoute()

    // 按 route_name 聚合期望态
    const byRoute = new Map<string, RouteExpectation>()
    const routeOf = (r: string): RouteExpectation => {
      const e = byRoute.get(r) ?? { present: new Map<string, number>(), defer: new Set<string>() }
      byRoute.set(r, e)
      return e
    }
    for (const g of rows) {
      if (!g.route_name) continue
      const consumer = consumers.getById(g.consumer_id)
      if (!consumer) continue // grant 指向已删除消费者：无法定位网关名，交同步/人工处理
      const system = systems.getById(consumer.system_id)
      const presence = grantPresence(g, consumer, system, now)
      const route = routeOf(g.route_name)
      if (presence === 'present') {
        if (!route.present.has(consumer.consumer_name)) route.present.set(consumer.consumer_name, g.id)
      } else if (presence === 'defer') {
        // 身份开通同步在途：登记为 defer，下方对其既不补写也不移除，避免与统一同步服务打架。
        route.defer.add(consumer.consumer_name)
      }
      // absent：不进 present/defer；下方按"已知消费者"判定 stale 后移除
    }

    const drifts: Drift[] = []
    const routeErrors: { routeName: string; error: string }[] = []
    let repaired = 0
    let checkedRoutes = 0

    // 受管路由全集（含零授权路由）：以模型目录 route_name 为准，并纳入期望态里出现的路由。
    const managedRoutes = new Set<string>(byRoute.keys())
    for (const m of modelCatalog.listWithRoutes()) if (m.route_name) managedRoutes.add(m.route_name)

    for (const routeName of managedRoutes) {
      const { present, defer } = byRoute.get(routeName) ?? { present: new Map<string, number>(), defer: new Set<string>() }
      let allow: string[]
      try {
        allow = await console.getRouteAllowList(routeName)
      } catch (err) {
        routeErrors.push({ routeName, error: String((err as Error)?.message ?? err) })
        continue
      }
      checkedRoutes++
      const allowSet = new Set(allow)

      // 1) 期望 present 但网关缺失 → 补写
      for (const [consumerName, grantId] of present) {
        if (allowSet.has(consumerName)) continue
        let action: Drift['action'] = 'alerted'
        try {
          await console.addToRouteAllow(routeName, consumerName)
          action = 'repaired'
          repaired++
        } catch (err) {
          logRepairFailure(routeName, consumerName, err)
        }
        drifts.push({ type: 'missing_in_higress', routeName, consumerName, grantId, action })
      }

      // 2) 网关多余的条目
      const seen = new Set<string>()
      for (const name of allow) {
        if (present.has(name) || defer.has(name) || seen.has(name)) continue
        seen.add(name)
        const known = consumers.getByConsumerName(name)
        // 外部接入消费者只读：其身份合法存在于网关、由 Higress 侧管理；虽已录入本地 consumers 表（故 known），
        // 但本地无 present 权限也绝不当作 stale 移除，否则会从共享路由删除外部身份、打断其业务（spec §5/§7）。
        if (known?.origin === 'external') continue
        if (known) {
          // 明确归属本系统消费者、但本地已非 present（撤销/到期/停用）→ 移除
          try {
            await console.removeFromRouteAllow(routeName, name)
            repaired++
            drifts.push({ type: 'stale_in_higress', routeName, consumerName: name, action: 'repaired' })
          } catch (err) {
            logRepairFailure(routeName, name, err)
            drifts.push({ type: 'stale_in_higress', routeName, consumerName: name, action: 'alerted' })
          }
        } else {
          // 未知身份 → 仅告警，绝不删除
          drifts.push({ type: 'orphan_in_higress', routeName, consumerName: name, action: 'alerted' })
        }
      }
    }

    audit.log({
      actor: ACTOR,
      action: 'consistency_check',
      target_type: 'route',
      target_id: null,
      detail: {
        checkedRoutes,
        checkedGrants: rows.length,
        driftCount: drifts.length,
        repaired,
        drifts,
        routeErrors,
      },
      created_at: clock(),
    })

    return { checkedRoutes, checkedGrants: rows.length, drifts, repaired }
  }
}

/** 补写/移除失败日志：模块级函数避开 check() 内 `console` 被 deps.console 遮蔽。失败不改本地状态，下轮重试。 */
function logRepairFailure(routeName: string, consumerName: string, err: unknown): void {
  console.warn(
    `[consistency] repair failed route=${routeName} consumer=${consumerName}: ${String(
      (err as Error)?.message ?? err,
    )}`,
  )
}
