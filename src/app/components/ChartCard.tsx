'use client'

/**
 * 图表卡片外壳：统一标题/提示 + loading→error→empty→children 的优先级渲染。
 * 让各用量图表组件只关心「画什么」，把「加载中/失败/无数据」的呈现收敛到一处。
 */
export function ChartCard(props: {
  title: string
  loading?: boolean
  error?: string | null
  empty?: boolean
  hint?: string
  children?: React.ReactNode
}) {
  const { title, loading, error, empty, hint, children } = props
  return (
    <div className="card">
      <h2>{title}</h2>
      {hint ? <div className="field-hint">{hint}</div> : null}
      {loading ? (
        <div className="muted">加载中…</div>
      ) : error ? (
        <div className="alert alert-error">{error}</div>
      ) : empty ? (
        <div className="muted">无数据。</div>
      ) : (
        children
      )}
    </div>
  )
}
