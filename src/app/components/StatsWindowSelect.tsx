'use client'

import { useRef, useState } from 'react'

/**
 * 统计窗口选择器（spec 2026-11-03 §5）：预设（近 1/7/30/90/180/365 天）+ 自定义天数（1–366）。
 * 自定义输入只在合法时回调 onChange，非法期间父级保持上一个合法窗口（不发起非法请求）。
 * 由数据看板整体视图与系统详情页共用；窗口锚定数据截止日（through），由服务端解析。
 */

/** 预设窗口选项：value 即后端 window 参数（Nd 形式）。 */
const PRESETS: { value: string; label: string }[] = [
  { value: '1d', label: '近 1 天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' },
  { value: '180d', label: '近 180 天' },
  { value: '365d', label: '近 365 天' },
]

const PRESET_VALUES = new Set(PRESETS.map((p) => p.value))

/**
 * 自定义天数输入 → 窗口参数：trim 后须为 1–366 的整数，返回 `Nd`；否则 null（调用方不发起请求）。
 */
export function parseCustomWindow(raw: string): string | null {
  const trimmed = raw.trim()
  if (!/^[1-9]\d{0,2}$/.test(trimmed)) return null
  const n = Number(trimmed)
  if (n < 1 || n > 366) return null
  return `${n}d`
}

export function StatsWindowSelect({ value, onChange }: { value: string; onChange: (window: string) => void }) {
  const isPreset = PRESET_VALUES.has(value)
  // mode 初值依 value：预设值直选预设项；非预设（Nd 自定义）落到「自定义…」项。
  const [mode, setMode] = useState<'preset' | 'custom'>(isPreset ? 'preset' : 'custom')
  // 自定义输入框初值：预设时空、自定义时去掉 d 后缀的天数。
  const [customRaw, setCustomRaw] = useState(isPreset ? '' : value.replace(/d$/, ''))

  // 记录本组件最后向父级发出的值：区分「自身 onChange 回流」与「父级外部改写」。
  const emittedRef = useRef(value)
  // 父级外部改写 value 时（如 URL 驱动/重置）重派生内部 state，避免 select 显示与实际窗口失同步；
  // 自身回调回流不重派生，否则输入以预设值为前缀的中间态（如想输 15 先敲 1）会被强制切回预设。
  const [prevValue, setPrevValue] = useState(value)
  if (value !== prevValue) {
    setPrevValue(value)
    if (value !== emittedRef.current) {
      const p = PRESET_VALUES.has(value)
      setMode(p ? 'preset' : 'custom')
      setCustomRaw(p ? '' : value.replace(/d$/, ''))
    }
  }

  const onCustomInput = (v: string) => {
    setCustomRaw(v)
    const parsed = parseCustomWindow(v)
    if (parsed !== null) {
      emittedRef.current = parsed
      onChange(parsed)
    }
  }

  return (
    <>
      <select
        value={mode === 'custom' ? 'custom' : value}
        onChange={(e) => {
          const v = e.target.value
          if (v === 'custom') {
            setMode('custom')
            return
          }
          setMode('preset')
          emittedRef.current = v
          onChange(v)
        }}
      >
        {PRESETS.map((p) => (
          <option key={p.value} value={p.value}>
            {p.label}
          </option>
        ))}
        <option value="custom">自定义…</option>
      </select>
      {mode === 'custom' && (
        <span style={{ marginLeft: 4 }}>
          <input
            type="number"
            min={1}
            max={366}
            value={customRaw}
            onChange={(e) => onCustomInput(e.target.value)}
            style={{ width: 72 }}
          />
          {' 天'}
          {customRaw !== '' && parseCustomWindow(customRaw) === null && (
            <span className="muted"> 请输入 1–366 的整数天数</span>
          )}
        </span>
      )}
    </>
  )
}
