import AntButton from 'antd/es/button'
import type { ComponentProps } from 'react'

// 独立挂载的弹窗和主界面需保持相同的中文按钮名，避免两字标签被拆开。
export default function Button(props: ComponentProps<typeof AntButton>) {
  return <AntButton autoInsertSpace={false} {...props} />
}
