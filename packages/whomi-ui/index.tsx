import type { ComponentProps, PropsWithChildren } from 'react'
import AntButton from 'antd/es/button'
import Card from 'antd/es/card'
import ConfigProvider from 'antd/es/config-provider'
import Flex from 'antd/es/flex'
import zhCN from 'antd/es/locale/zh_CN'

// Keep the original control metrics. The scoped stylesheet adds Whomi's materials.
export const whomiTheme = {
  token: {
    colorPrimary: '#c44620',
    colorInfo: '#c44620',
    colorBorderSecondary: '#e0e5eb',
    colorTextPlaceholder: '#6a7480',
    colorLink: '#b83b12',
    colorText: '#26303d',
    colorTextSecondary: '#5c6674',
    colorBorder: '#d3d9e2',
    colorBgLayout: '#f5f7f9',
    colorBgTextHover: '#f0f3f6',
    colorBgTextActive: '#e5eaf0',
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    fontSize: 14,
    controlHeight: 32,
    borderRadius: 8,
    borderRadiusLG: 12,
    motion: false,
  },
  components: {
    Menu: {
      itemHeight: 44, itemMarginInline: 0, itemMarginBlock: 2, itemBorderRadius: 8,
      itemHoverBg: '#f0f3f6', itemSelectedBg: '#fff0e8', itemSelectedColor: '#b83b12',
    },
    Button: { fontWeight: 500, primaryShadow: 'none', defaultShadow: 'none', dangerShadow: 'none' },
  },
}

export function WhomiProvider({ children }: PropsWithChildren) {
  return <ConfigProvider locale={zhCN} theme={whomiTheme} tabs={{ className: 'w-tabs' }} wave={{ disabled: true }}>{children}</ConfigProvider>
}

type ButtonProps = ComponentProps<typeof AntButton>

export function Button(props: ButtonProps) {
  return <AntButton autoInsertSpace={false} {...props} />
}

export function IconButton({ className = '', ...props }: ButtonProps & { 'aria-label': string }) {
  return <Button type="text" shape="circle" {...props} className={`w-icon-button ${className}`} />
}

export function Toolbar({ className = '', ...props }: ComponentProps<typeof Flex>) {
  return <Flex align="center" {...props} className={`w-toolbar ${className}`} />
}

export function ReadingCard({ className = '', ...props }: ComponentProps<typeof Card>) {
  return <Card {...props} className={`w-reading ${className}`} />
}

type SurfaceProps = ComponentProps<'div'>

export function ActionRow({ className = '', ...props }: SurfaceProps) {
  return <div {...props} className={`w-action-row ${className}`} />
}

export function ReadingSurface({ className = '', ...props }: SurfaceProps) {
  return <div {...props} className={`w-reading ${className}`} />
}

export function GlassSurface({ className = '', ...props }: SurfaceProps) {
  return <div {...props} className={`w-glass ${className}`} />
}

export function Sidebar({ className = '', ...props }: SurfaceProps) {
  return <div {...props} className={`w-sidebar ${className}`} />
}

// Retain compound controls (Input.Search, Radio.Group, etc.) and their native types.
export { default as Input } from 'antd/es/input'
export { default as Switch } from 'antd/es/switch'
export { default as Select } from 'antd/es/select'
export { default as Checkbox } from 'antd/es/checkbox'
export { default as Radio } from 'antd/es/radio'
export { default as Tabs } from 'antd/es/tabs'
export { default as Menu } from 'antd/es/menu'
export { default as Popover } from 'antd/es/popover'
export { default as Dropdown } from 'antd/es/dropdown'
export { default as Modal } from 'antd/es/modal'
export { default as Drawer } from 'antd/es/drawer'
export { default as Tooltip } from 'antd/es/tooltip'
export { default as Progress } from 'antd/es/progress'
export { default as Alert } from 'antd/es/alert'
export { default as Avatar } from 'antd/es/avatar'
export { default as Badge } from 'antd/es/badge'
export { default as Divider } from 'antd/es/divider'
export { default as Segmented } from 'antd/es/segmented'
export { default as Spin } from 'antd/es/spin'
