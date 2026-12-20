import { createContext, useContext, useRef, useImperativeHandle, type ComponentProps, type ReactNode, type Ref, type ChangeEvent } from 'react'
import AntButton from 'antd/es/button'
import AntInput from 'antd/es/input'
import AntSwitch from 'antd/es/switch'
import { Button as FluentButton, Switch as FluentSwitch, Input as FluentInput, FluentProvider, webLightTheme } from '@fluentui/react-components'
import { ActionButton, Button as SpectrumButton, Switch as SpectrumSwitch, Provider, lightTheme, TextField } from '@adobe/react-spectrum'
import clsx from 'clsx'

const Variant = createContext('A')
const theme = {
  ...webLightTheme, colorBrandBackground: '#c44620', colorBrandBackgroundHover: '#aa3718',
  colorBrandBackgroundPressed: '#8e2f11', colorBrandStroke1: '#c44620', colorCompoundBrandStroke: '#c44620',
  colorCompoundBrandBackground: '#c44620', colorCompoundBrandBackgroundHover: '#aa3718',
  colorCompoundBrandBackgroundPressed: '#8e2f11', colorCompoundBrandStrokeHover: '#aa3718',
  colorBrandForeground1: '#b83b12', colorBrandForeground2: '#b83b12',
}
// Whomi's existing drawers and popovers mount directly under body, outside both providers.
for (const [token, value] of Object.entries(theme)) document.body.style.setProperty('--' + token, String(value))
for (const group of [lightTheme.global, lightTheme.light, lightTheme.medium]) {
  document.body.classList.add(...Object.values(group ?? {}))
}

export function Controls({ value, children }: { value: string; children: ReactNode }) {
  return <Variant.Provider value={value}>
    <FluentProvider theme={theme} className="lab-root" style={{ display:'contents' }}>
      <Provider theme={lightTheme} locale="zh-CN" colorScheme="light" scale="medium" UNSAFE_className="lab-root" UNSAFE_style={{ display:'contents' }}>
        {children}
      </Provider>
    </FluentProvider>
  </Variant.Provider>
}

type ButtonProps = ComponentProps<typeof AntButton>
export function Button(props: ButtonProps) {
  const variant = useContext(Variant)
  const { children, type, htmlType = 'button', className = '', color, danger, icon, ref, disabled, ...rest } = props
  const primary = type === 'primary' || color === 'primary' && props.variant === 'filled'
  const quiet = type === 'text' || type === 'link'
  const classes = clsx('lab-btn ant-btn', className, type && 'ant-btn-' + type, primary && 'lab-primary', danger && 'lab-danger')
  // Radix triggers, the anchor for the reference popover and custom listboxes require native event forwarding.
  if (props.href || props.loading || props.role || props.onPointerDown || props.onMouseEnter || props.onKeyDown ||
    /cherry-model|reference-chip|cherry-provider-more/.test(className)) {
    return <AntButton autoInsertSpace={false} {...props} />
  }
  if (variant === 'D') {
    const { variant: _variant, size: _size, block: _block, ...button } = rest
    return <FluentButton {...button as ComponentProps<typeof FluentButton>} ref={ref as Ref<HTMLButtonElement>}
      type={htmlType} appearance={primary ? 'primary' : quiet ? 'subtle' : 'secondary'} disabled={disabled}
      className={classes}>{icon}{children}</FluentButton>
  }
  if (variant === 'E') return <AdobeAction {...props} className={classes} primary={primary} quiet={quiet} />
  return <AntButton autoInsertSpace={false} {...props} />
}

function AdobeAction({ ref, children, className, icon, primary, quiet, htmlType = 'button', disabled,
  danger, ...props }: ButtonProps & { primary: boolean; quiet: boolean }) {
  const element = useRef<HTMLButtonElement | null>(null)
  useImperativeHandle(ref as Ref<HTMLButtonElement>, () => element.current!)
  const action = {
    UNSAFE_className: className, type: htmlType, isDisabled: disabled, form: props.form,
    'aria-label': props['aria-label'], 'aria-expanded': props['aria-expanded'], 'aria-controls': props['aria-controls'],
    'aria-pressed': props['aria-pressed'], 'aria-haspopup': props['aria-haspopup'], id: props.id,
    onClick: props.onClick,
    ref(handle: { UNSAFE_getDOMNode(): HTMLElement | null } | null) {
      const node = element.current = handle?.UNSAFE_getDOMNode() as HTMLButtonElement
      if (!node) return
      for (const [name, value] of Object.entries(props)) {
        if ((name.startsWith('aria-') || name.startsWith('data-') || name === 'title') && value != null)
          node.setAttribute(name, String(value))
      }
    },
  }
  if (primary || className?.includes('ms-button'))
    return <SpectrumButton {...action} variant={danger ? 'negative' : primary ? 'accent' : 'secondary'} style={primary ? 'fill' : 'outline'}>{icon}{children}</SpectrumButton>
  return <ActionButton {...action} isQuiet={quiet}>{icon}{children}</ActionButton>
}

export function Toggle(props: { checked: boolean; disabled?: boolean; onClick: () => void; 'aria-label': string }) {
  const variant = useContext(Variant)
  const { checked, disabled, onClick } = props
  const label = props['aria-label']
  if (variant === 'D' || variant === 'E') return <span className="lab-switch" onKeyDown={e => {
    if (e.key === 'Enter' && !disabled) { e.preventDefault(); e.stopPropagation(); onClick() }
  }}>{variant === 'D'
    ? <FluentSwitch aria-label={label} checked={checked} disabled={disabled} onChange={onClick} />
    : <SpectrumSwitch isEmphasized aria-label={label} isSelected={checked} isDisabled={disabled} onChange={onClick} />}</span>
  return <AntSwitch {...props} />
}

function ModelField(props: ComponentProps<typeof AntInput>) {
  const variant = useContext(Variant)
  if (props.prefix || props.suffix || props.ref || props.variant === 'borderless') return <AntInput {...props} />
  const { id, type, name, value, maxLength, placeholder, disabled, onChange, onBlur, status } = props
  const common = { id, name, value: String(value ?? ''), maxLength, placeholder, onBlur, 'aria-label': props['aria-label'],
    'aria-describedby': props['aria-describedby'], 'aria-invalid': props['aria-invalid'] }
  if (variant === 'D') return <FluentInput {...common} className="lab-field" disabled={disabled}
    type={type === 'url' ? 'url' : 'text'} onChange={onChange} />
  if (variant === 'E') return <TextField {...common} UNSAFE_className="lab-field" width="100%" type={type === 'url' ? 'url' : 'text'}
    isDisabled={disabled} validationState={status === 'error' ? 'invalid' : undefined}
    onChange={text => onChange?.({ target: { value:text } } as ChangeEvent<HTMLInputElement>)} />
  return <AntInput {...props} />
}
export const Field = Object.assign(ModelField, { TextArea: AntInput.TextArea })
