import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'Higress 消费者自助管理',
  description: '大模型 APIKEY 申请、审批、有效期管控与用量统计',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh">
      <body>{children}</body>
    </html>
  )
}
