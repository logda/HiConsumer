/**
 * 趋势序列 CSV 导出纯函数（spec 2026-11-03 §6）：导出当前窗口 + 粒度的 timeseries 表格。
 * UTF-8 带 BOM + CRLF 行尾，Excel/WPS 双击直开不乱码；字段仅日期与数值，无需转义。
 * 零依赖（不引 xlsx 库），下载触发（Blob + <a download>）由 UsageChartsPanel 内联完成。
 */
import type { TsPoint } from './UsageCharts'

const CSV_HEADER = '日期,输入Token,输出Token,调用量'

/** 趋势序列 → CSV 文本：首行表头，逐行 `YYYY-MM-DD,input,output,requests`，末行带换行。 */
export function trendToCsv(points: TsPoint[]): string {
  const lines = [CSV_HEADER]
  for (const p of points) {
    lines.push(`${p.ts.slice(0, 10)},${p.input},${p.output},${p.requests}`)
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/** 导出文件名：`用量趋势_{scope}_{window}_{granularity}_{YYYYMMDD}.csv`（YYYYMMDD 为导出当日，UTC）。 */
export function trendCsvFilename(scope: string, window: string, granularity: string): string {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return `用量趋势_${scope}_${window}_${granularity}_${day}.csv`
}
