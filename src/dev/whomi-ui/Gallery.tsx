import { useEffect, useRef, useState } from 'react'
import {
  ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, FileText, Layers,
  ListTree, MessageCircle, MousePointer2, Palette, PanelLeftClose, PanelLeftOpen, PanelsTopLeft,
  Pencil, Quote, RefreshCw, Search, SlidersHorizontal, SquarePen, Star, X,
} from 'lucide-react'
import {
  ActionRow, Alert, Avatar, Badge, Button, Checkbox, Divider, Drawer, Dropdown, GlassSurface, IconButton,
  Input, Menu, Modal, Popover, Progress, Radio, ReadingSurface, Segmented, Select, Sidebar,
  Spin, Switch, Tabs, Toolbar, Tooltip,
} from '../../../packages/whomi-ui'
import symbol from '../../../assets/branding/whomi-symbol.png'
import wordmark from '../../../assets/branding/whomi-wordmark.png'
import './gallery.css'

// 与 008 的合成聊天同源。展示页不需要加载桌面资料接口。
const pairs = [
  ['周六还去江边拍日落吗？我看天气终于放晴了。', '去呀。你几点能从工作室出来？'],
  ['四点半吧。最近修路，怕赶不上你们那班船。', '那就不赶船了。我们在南岸走走，桥底下有一条小路。'],
  ['可你不是想拍对岸的灯塔吗？', '想啊，不过上次你说过，最喜欢看灯一盏一盏亮起来。'],
]
const contacts = ['林夏', '周屿', '许棠']
const models = ['Cove 3', 'Cove 3 Mini', 'Reed Pro'].map(value => ({ value, label: value }))

function Conversation({ selected, index = 0 }: { selected: boolean; index?: number }) {
  return <div className="ui-messages" aria-live="polite" data-selected={selected}>
    {pairs[index].map((line, i) => <div key={line} className="ui-message">
      <Avatar size={36}>{i ? '我' : '林'}</Avatar>
      <div><small>{i ? '我' : '林夏'}　18:{30 + index * 4 + i * 2}</small><p>{line}</p></div>
    </div>)}
  </div>
}

const palette = [
  ['品牌橙', 'accent'], ['本人消息', 'bubble-self'], ['阅读底色', 'reading-bg'],
  ['正文', 'text'], ['辅助文字', 'text-muted'], ['分隔线', 'line'],
]
function Foundations() {
  const [index, setIndex] = useState(0)
  const [picked, setPicked] = useState<number>()
  const [spec, setSpec] = useState('排版')
  const style = getComputedStyle(document.documentElement)
  const token = (name: string) => style.getPropertyValue('--whomi-' + name).trim()
  return <>
    <div className="ui-split">
      <section className="ui-scene">
        <Toolbar className="ui-reader-tools">
          <Tooltip title="上一条"><IconButton aria-label="上一条" icon={<ChevronLeft />} onClick={() => setIndex((index + pairs.length - 1) % pairs.length)} /></Tooltip>
          <span>{index + 1} / {pairs.length}</span>
          <Tooltip title="下一条"><IconButton aria-label="下一条" icon={<ChevronRight />} onClick={() => setIndex((index + 1) % pairs.length)} /></Tooltip>
          <Divider orientation="vertical" />
          <Button type={picked === index ? 'primary' : 'text'} aria-pressed={picked === index}
            icon={picked === index ? <Check /> : <Quote />} onClick={() => setPicked(picked === index ? undefined : index)}>
            {picked === index ? '已引用' : '引用'}
          </Button>
        </Toolbar>
        <Conversation index={index} selected={picked === index} />
      </section>
      <ReadingSurface className="ui-block">
        <h2>颜色</h2>
        <div className="ui-palette">{palette.map(([name, variable]) => {
          const color = token(variable)
          return <div key={name}><span style={{ background: color }} /><strong>{name}</strong><code>{color}</code></div>
        })}</div>
      </ReadingSurface>
    </div>
    <ReadingSurface className="ui-block">
      <Tabs activeKey={spec} onChange={setSpec} items={['排版', '间距', '圆角', '材质'].map(key => ({ key, label: key }))} />
      {spec === '排版' && <div className="ui-type">
        {[
          ['页面标题', 28, '个人总览'], ['阅读标题', 24, '给迟到的人留一盏灯'],
          ['侧窗标题', 17, 'AI 对话'], ['正文', 15, '灯一盏一盏亮起来，我们在旧书店碰面。'], ['辅助文字', 13, '林夏　周五 18:30'],
        ].map(([role, size, text]) => <div key={role}><span>{role}</span><code>{size}px</code><b style={{ fontSize: Number(size), fontWeight: Number(size) > 15 ? 650 : 400 }}>{text}</b></div>)}
      </div>}
      {spec === '间距' && <div className="ui-steps">{[1, 2, 3, 4, 6, 8].map(n => <div key={n}>
        <code>{token('space-' + n)}</code><i style={{ width: token('space-' + n) }} /></div>)}</div>}
      {spec === '圆角' && <div className="ui-radii">{[['输入框', 13], ['消息气泡', 19], ['弹窗', 20], ['阅读区', 24], ['输入区', 25], ['工具栏', 28]].map(([name, size]) =>
        <div key={name}><i style={{ borderRadius: Number(size) }} />{name}<code>{size}px</code></div>)}</div>}
      {spec === '材质' && <div className="ui-list">{[['侧栏', 'sidebar-blur'], ['工具栏', 'blur'], ['正文', 'reading-bg']].map(([name, value]) =>
        <div key={name}><strong>{name}</strong><code>{token(value)}</code></div>)}</div>}
    </ReadingSurface>
  </>
}

function Actions() {
  const [save, setSave] = useState('保存示例')
  const [favorite, setFavorite] = useState(false)
  const [index, setIndex] = useState(0)
  const [selected, setSelected] = useState(false)
  useEffect(() => {
    if (save !== '保存中') return
    const timer = window.setTimeout(() => setSave('已保存'), 900)
    return () => clearTimeout(timer)
  }, [save])
  return <>
    <ReadingSurface className="ui-block">
      <h2>按钮</h2>
      <ActionRow>
        <Button type="primary" loading={save === '保存中'} disabled={save === '已保存'} onClick={() => setSave('保存中')}>{save}</Button>
        <Button onClick={() => { setSave('保存示例'); setFavorite(false) }}>重置</Button>
        <Button type="text" icon={<Star fill={favorite ? 'currentColor' : 'none'} />} aria-pressed={favorite}
          onClick={() => setFavorite(!favorite)}>{favorite ? '已收藏' : '收藏'}</Button>
        <Button disabled>不可用</Button>
      </ActionRow>
    </ReadingSurface>
    <section className="ui-scene ui-actions">
      <h2>阅读工具栏</h2>
      <Toolbar>
        <Tooltip title="选择消息"><IconButton aria-label="选择消息" icon={<MousePointer2 />} aria-pressed={selected}
          onClick={() => setSelected(!selected)} /></Tooltip>
        <Button type="text" disabled={!index} icon={<ChevronLeft />} onClick={() => setIndex(index - 1)}>上一条</Button>
        <Button type="text" disabled={index === pairs.length - 1} icon={<ChevronRight />} onClick={() => setIndex(index + 1)}>下一条</Button>
      </Toolbar>
      <Conversation index={index} selected={selected} />
    </section>
  </>
}

function Inputs() {
  const [query, setQuery] = useState('')
  const [message, setMessage] = useState('')
  const [who, setWho] = useState(contacts[0])
  const [model, setModel] = useState(models[0].value)
  const [mode, setMode] = useState('日常对话')
  const [quote, setQuote] = useState(true)
  const matches = contacts.filter(name => name.includes(query.trim()))
  return <div className="ui-split ui-inputs">
    <GlassSurface className="ui-block">
      <h2>会话</h2>
      <Input.Search aria-label="搜索会话" placeholder="搜索会话" searchIcon={<Search aria-label="搜索" />} value={query} allowClear onChange={e => setQuery(e.target.value)} onSearch={setQuery} />
      <div className="ui-results">{matches.length ? matches.map(name =>
        <Button key={name} className="w-list-item" type="text" aria-label={name} aria-pressed={name === who} onClick={() => setWho(name)}>
          <Avatar size={28}>{name[0]}</Avatar>{name}
        </Button>) : <p>未找到会话</p>}</div>
    </GlassSurface>
    <ReadingSurface className="ui-block">
      <h2>提问设置</h2>
      <div className="ui-form">
        <label>提问对象<Input readOnly value={who} /></label>
        <label>对话模型<Select aria-label="对话模型" value={model} onChange={setModel} options={models} /></label>
        <Radio.Group aria-label="提问方式" value={mode} onChange={e => setMode(e.target.value)} options={['日常对话', '沟通复盘']} />
        <Checkbox checked={quote} onChange={e => setQuote(e.target.checked)}>附上引用原文</Checkbox>
        <label>问题<Input.TextArea rows={3} showCount maxLength={120} placeholder="想问些什么？" value={message} onChange={e => setMessage(e.target.value)} /></label>
        <Button type="text" onClick={() => { setWho(contacts[0]); setModel(models[0].value); setMode('日常对话'); setQuote(true); setMessage(''); setQuery('') }}>恢复默认</Button>
      </div>
    </ReadingSurface>
  </div>
}

function Feedback() {
  const [percent, setPercent] = useState(0)
  const [view, setView] = useState('会话')
  const busy = percent > 0 && percent < 100
  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => setPercent(n => Math.min(n + 10, 100)), 150)
    return () => clearInterval(timer)
  }, [busy])
  return <>
    <ReadingSurface className="ui-block">
      <Menu mode="horizontal" selectedKeys={[view]} onClick={({ key }) => setView(key)}
        items={['会话', '会话洞察'].map((key, i) => ({ label: key, key, icon: i ? <FileText /> : <MessageCircle /> }))} />
      <div className="ui-list">{contacts.map((name, i) => <div key={name}>
        <Badge dot={view === '会话' && i === 0}><Avatar>{name[0]}</Avatar></Badge>
        <strong>{name}</strong><span>{view === '会话' ? ['好，我带两杯热桂花茶。', '那其他作品放哪儿？', '有点紧张，明早要上台了。'][i] : ['给迟到的人留一盏灯', '第一次一起策展', '排练前的十分钟'][i]}</span>
      </div>)}</div>
    </ReadingSurface>
    <ReadingSurface className="ui-block">
      <div className="ui-heading"><h2>同步模型</h2>{busy && <Spin size="small" />}</div>
      <Progress percent={percent} />
      <div className="ui-row">
        <Button type={busy ? 'default' : 'primary'} icon={busy ? <X /> : <RefreshCw />}
          onClick={() => setPercent(busy ? 0 : 10)}>{busy ? '取消同步' : percent === 100 ? '重新同步' : '开始同步'}</Button>
        <span role="status">{busy ? '正在同步' : percent === 100 ? '同步完成' : ''}</span>
      </div>
    </ReadingSurface>
  </>
}

function LayersDemo() {
  const [name, setName] = useState('云汀工作室')
  const [draft, setDraft] = useState('')
  const [drawer, setDrawer] = useState(false)
  const [modal, setModal] = useState(false)
  const [fail, setFail] = useState(false)
  const [error, setError] = useState(false)
  function edit() { setDraft(name); setError(false); setDrawer(true) }
  function save() {
    if (fail) { setFail(false); setError(true); return }
    setName(draft.trim())
    setDrawer(false)
  }
  return <>
    <ReadingSurface className="ui-block">
      <div className="ui-heading">
        <h2>模型服务</h2>
        <label className="ui-inline">模拟保存失败<Switch aria-label="模拟保存失败" checked={fail} onChange={setFail} /></label>
      </div>
      <Divider />
      <div className="ui-row">
        <Avatar>{name[0]}</Avatar><strong>{name}</strong>
        <Popover title="连接协议" content="此服务商使用 OpenAI Chat Completions 协议。" trigger="click">
          <IconButton icon={<CircleHelp />} aria-label="查看连接协议" />
        </Popover>
      </div>
      <div className="ui-row">
        <Button type="primary" icon={<Pencil />} onClick={edit}>编辑服务商</Button>
        <Dropdown trigger={['click']} menu={{ items: [{ key: 'edit', label: '编辑' }, { key: 'reset', label: '重置名称' }],
          onClick: ({ key }) => key === 'edit' ? edit() : setModal(true) }}>
          <Button>更多操作<ChevronDown /></Button>
        </Dropdown>
      </div>
    </ReadingSurface>
    <Drawer title="编辑服务商" open={drawer} onClose={() => setDrawer(false)} size={440} styles={{ header: { paddingTop: 40 } }}
      footer={<div className="ui-row ui-end"><Button onClick={() => setDrawer(false)}>取消</Button>
        <Button type="primary" disabled={!draft.trim()} onClick={save}>{error ? '重试保存' : '保存'}</Button></div>}>
      <div className="ui-form">
        <label>服务商名称<Input aria-label="服务商名称" value={draft} onChange={e => setDraft(e.target.value)} maxLength={30} /></label>
        {error && <Alert type="error" showIcon title="模拟连接失败，修改尚未保存。" />}
      </div>
    </Drawer>
    <Modal title="重置名称" open={modal} okText="重置" cancelText="取消" onCancel={() => setModal(false)}
      onOk={() => { setName('云汀工作室'); setModal(false) }}>将服务商名称恢复为「云汀工作室」？</Modal>
  </>
}

function Combined() {
  const [draft, setDraft] = useState('这次见面，我们是怎么定下来的？')
  const [sent, setSent] = useState('')
  const [quote, setQuote] = useState(true)
  const [model, setModel] = useState(models[0].value)
  return <div className="ui-split">
    <section className="ui-scene"><div className="ui-heading">
      <h2>林夏</h2><Toolbar><Button type="text" aria-pressed={quote} icon={<Quote />} onClick={() => setQuote(!quote)}>
        {quote ? '取消引用' : '引用消息'}</Button></Toolbar>
    </div><Conversation selected={quote} /></section>
    <ReadingSurface className="ui-block ui-compose">
      <div className="ui-heading"><h2>AI 对话</h2>
        <Tooltip title="新建对话"><IconButton aria-label="新建对话" icon={<SquarePen />} onClick={() => { setDraft(''); setSent(''); setQuote(false) }} /></Tooltip>
      </div>
      {sent && <div className="ui-sent"><p>{sent}</p><small role="status">已发送</small></div>}
      <div className="ui-editor">
        {quote && <Popover trigger="click" title="引用预览" content={<div className="ui-quote-preview">
          <p>林夏　{pairs[0][0]}</p><p>我　{pairs[0][1]}</p>
          <Button type="text" onClick={() => setQuote(false)}>移除引用</Button>
        </div>}><Button size="small" icon={<Quote />}>1 组引用</Button></Popover>}
        <Input.TextArea aria-label="向 AI 提问" placeholder="输入消息…" value={draft} onChange={e => setDraft(e.target.value)} variant="borderless" autoSize={{ minRows: 3, maxRows: 6 }} />
        <div className="ui-heading">
          <Select aria-label="对话模型" value={model} onChange={setModel} options={models} />
          <IconButton type="primary" aria-label="发送给 AI" icon={<ArrowUp />} disabled={!draft.trim()} onClick={() => { setSent(draft); setDraft(''); setQuote(false) }} />
        </div>
      </div>
    </ReadingSurface>
  </div>
}

const pages = [
  { name: '设计基础', Icon: Palette, Page: Foundations },
  { name: '按钮与工具栏', Icon: MousePointer2, Page: Actions },
  { name: '输入与选择', Icon: SlidersHorizontal, Page: Inputs },
  { name: '导航与反馈', Icon: ListTree, Page: Feedback },
  { name: '菜单与浮层', Icon: Layers, Page: LayersDemo },
  { name: '组合示例', Icon: PanelsTopLeft, Page: Combined },
]

export default function Gallery() {
  const [page, setPage] = useState(0)
  const [solid, setSolid] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const main = useRef<HTMLElement>(null)
  function changeMaterial(value: string | number) {
    const root = document.documentElement
    if (value === '实色') root.dataset.whomiMaterial = 'solid'
    else delete root.dataset.whomiMaterial
    setSolid(value === '实色')
  }
  useEffect(() => () => { delete document.documentElement.dataset.whomiMaterial }, [])
  const { Page, name } = pages[page]
  return <div className="ui-gallery w-canvas" data-collapsed={collapsed}>
    <Sidebar className="ui-rail">
      <div className="ui-brand">
        <div className="ui-logo"><img src={symbol} alt="Whomi" /></div><div className="ui-wordmark"><img src={wordmark} alt="" /></div>
        <IconButton aria-label={collapsed ? '展开目录' : '收起目录'} icon={collapsed ? <PanelLeftOpen /> : <PanelLeftClose />} onClick={() => setCollapsed(!collapsed)} />
      </div>
      <nav aria-label="组件目录">{pages.map(({ name, Icon }, index) =>
        <Button key={name} className="ui-nav w-nav-item" type="text" icon={<Icon />}
          title={name} aria-label={name} aria-current={page === index ? 'page' : undefined}
          onClick={() => { setPage(index); main.current?.scrollTo(0, 0) }}><span>{name}</span></Button>)}
      </nav>
    </Sidebar>
    <main ref={main}>
      <div className="ui-content">
        <header className="ui-heading">
          <h1>{name}</h1>
          <Segmented aria-label="界面材质" value={solid ? '实色' : '玻璃'} onChange={changeMaterial} options={['玻璃', '实色']} />
        </header>
        <Page />
      </div>
    </main>
  </div>
}
