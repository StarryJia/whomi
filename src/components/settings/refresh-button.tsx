import { RefreshCw } from 'lucide-react'
import { IconButton, Tooltip } from '../../../packages/whomi-ui'

type RefreshButtonProps = {
  label: string
  loading: boolean
  disabled?: boolean
  onClick: () => void
  'data-quota-primary'?: boolean
}

export function RefreshButton({ label, loading, disabled, ...props }: RefreshButtonProps) {
  return <Tooltip title={label} trigger={['hover', 'focus']}>
    <IconButton {...props} type="default" aria-label={label} icon={<RefreshCw size={16} aria-hidden="true" />}
      loading={loading} disabled={disabled} aria-busy={loading} aria-disabled={loading || !!disabled} />
  </Tooltip>
}
