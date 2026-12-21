import Result from 'antd/es/result'
import Spin from 'antd/es/spin'
import type { ReactNode } from 'react'
import type { ImportSnapshot } from '../../shared/import-contract'

export function ImportPending({ title, label, progress, children }: {
  title: string; label: string; progress?: ImportSnapshot['progress']; children?: ReactNode
}) {
  return <Result title={<h2 aria-live="polite">{title}</h2>} subTitle={children}
    icon={progress?.total
      ? <progress className="import-meter" aria-label={label} value={progress.processed} max={progress.total} />
      : <div role="progressbar" aria-label={label}><Spin size="large" /></div>} />
}
