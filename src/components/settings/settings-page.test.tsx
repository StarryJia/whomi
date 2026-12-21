import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultProcessing, type SettingsApi, type SettingsSnapshot } from '../../shared/settings-contract'
import { SettingsPage } from './settings-page'
import { defaultPrompts } from '../../shared/system-prompts'
import { ExceptionNoticeProvider } from '../ui/exception-notices'

function setup(withProvider = true, withModel = false, showExceptionNotices = false, firstReadError?: Error) {
  let state: SettingsSnapshot = { providers: withProvider ? [{ id: 'p1', name: '本地服务', baseUrl: 'http://127.0.0.1:1234/v1', enabled: true, hasCredential: true }] : [], models: withModel ? [{ id: 'm1', providerId: 'p1', label: '测试模型', model: 'alpha', baseUrl: 'http://127.0.0.1:1234/v1', enabled: true, hasCredential: true, contextWindow: 8192, maxTokens: 1024, version: 1 }] : [], processing: structuredClone(defaultProcessing), selectedModels: {}, debug: false }
  const api: SettingsApi = {
    getPrompts: async () => ({ ...defaultPrompts }), savePrompt: async (id, text) => ({ ...defaultPrompts, [id]: text }),
    getCodexQuota: async () => ({ state: 'disconnected' }),
    getAccountUsage: async () => ({ requests:0, inputTokens:null, outputTokens:null, partial:false }),
    getAccountStatus: async () => ({ state: 'disconnected' }), signInAccount: async () => ({ state: 'disconnected' }), cancelAccountSignIn: async () => {}, signOutAccount: async () => {}, setAccountEnabled: async () => {},
    get: vi.fn(async () => structuredClone(state)),
    saveProvider: vi.fn(async input => { const saved = { ...input, id: input.id ?? 'p2', hasCredential: input.apiKey === null ? false : true }; state.providers = [...state.providers.filter(p => p.id !== saved.id), saved]; return saved }),
    removeProvider: vi.fn(async id => { state.providers = state.providers.filter(p => p.id !== id) }),
    saveModel: vi.fn(async input => { const saved = { ...input, id: input.id ?? `m-${input.model}`, baseUrl: 'http://127.0.0.1:1234/v1', hasCredential: true, version: 1 }; state.models = [...state.models.filter(m => m.id !== saved.id), saved]; return saved }),
    removeModel: vi.fn(async id => { state.models = state.models.filter(m => m.id !== id) }),
    syncModels: vi.fn(async () => [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }]), testModel: vi.fn(async () => {}), stopModelTasks: vi.fn(async () => {}),
    saveProcessing: vi.fn(async input => { state = { ...state, processing: input }; return input }),
    selectModel: vi.fn(async () => {}), setDebug: vi.fn(async () => {}), getDiagnostics: vi.fn(async () => ({ version: '0.1.2', platform: 'win32', entries: [] })),
    getStorage: vi.fn(async () => ({ path: 'D:\\Whomi', defaultPath: 'D:\\Whomi', restartRequired: false })),
    openStorageDirectory: vi.fn(async () => {}),
    openErrorLogDirectory: vi.fn<SettingsApi['openErrorLogDirectory']>(async () => ({ path: 'D:\\Whomi\\logs' })),
    chooseStorage: vi.fn(async () => ({ token: 'choice', path: 'D:\\新的目录' })),
    relocateStorage: vi.fn(async () => ({ path: 'D:\\新的目录', defaultPath: 'D:\\Whomi', restartRequired: true })), restart: vi.fn(async () => {}),
  }
  if (firstReadError) vi.mocked(api.get).mockRejectedValueOnce(firstReadError)
  const onClose = vi.fn()
  const page = <SettingsPage api={api} onClose={onClose} />
  render(showExceptionNotices ? <ExceptionNoticeProvider>{page}</ExceptionNoticeProvider> : page)
  return { api, onClose, user: userEvent.setup() }
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
})

async function rejectProtocolChange() {
  const page = setup(true, true)
  vi.mocked(page.api.saveProvider).mockRejectedValueOnce({ code: 'MODEL_BUSY', action: '请先停止使用此模型的任务后重试。' })
  const protocol = await screen.findByRole('combobox', { name: '连接协议' })
  await page.user.click(protocol)
  await page.user.click(await screen.findByRole('option', { name: 'OpenAI Responses' }))
  await screen.findByRole('button', { name: '停止任务并重试' })
  return { ...page, protocol }
}

describe('正式设置', () => {
  it('全新配置只显示批准的预置，搜索中转名称仍可手动添加服务商', async () => {
    const { user } = setup(false)
    const results = within(await screen.findByRole('complementary', { name: '服务商列表' }))
    expect(results.getAllByRole('button', { pressed: false })).toHaveLength(25)
    expect(results.getByRole('button', { name: 'OpenAI' })).toBeVisible()
    await user.type(results.getByRole('textbox', { name: '搜索服务商' }), 'OpenRouter')
    expect(results.getByText('未找到服务商')).toBeVisible()
    await user.click(results.getByRole('button', { name: '添加服务商' }))
    expect(screen.getByRole('dialog', { name: '添加自定义服务商' })).toBeVisible()
  })
  it('自定义服务商可选择并重置头像，配置两个地址后用指定默认地址保存', async () => {
    const { api, user } = setup(false)
    await user.click(await screen.findByRole('button', { name: '添加服务商' }))
    const form = within(screen.getByRole('dialog'))
    await user.click(form.getByRole('button', { name: '内置头像' }))
    await user.click(screen.getByRole('button', { name: '使用 OpenAI 头像' }))
    await user.click(form.getByRole('button', { name: '重置头像' }))
    expect(form.getByRole('button', { name: '重置头像' })).toBeDisabled()
    await user.type(form.getByLabelText('服务商名称'), '实验网关')
    fireEvent.change(form.getByLabelText('OpenAI'), { target: { value: 'https://first.example/v1' } })
    await user.type(form.getByLabelText('Anthropic'), 'bad')
    await user.click(form.getByRole('button', { name: '保存' }))
    expect(form.getByRole('alert')).toBeVisible()
    fireEvent.change(form.getByLabelText('Anthropic'), { target: { value: 'https://second.example' } })
    expect(form.getByText('https://second.example/v1/messages')).toBeVisible()
    await user.click(form.getByRole('button', { name: '将 Anthropic 设为默认' }))
    await user.click(form.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'https://second.example', protocol: 'anthropic-messages',
      endpointUrls: { 'openai-completions': 'https://first.example/v1', 'anthropic-messages': 'https://second.example' }
    })))
  }, 15000)
  it('服务商编辑选择文本协议并随名称保存', async () => {
    const { user, api } = setup()
    await user.click(await screen.findByRole('button', { name: '本地服务更多操作' }))
    await user.click(screen.getByRole('menuitem', { name: '编辑' }))
    const editor = screen.getByRole('dialog', { name: '编辑服务商' })
    await user.type(within(editor).getByLabelText('Anthropic'), 'https://messages.example')
    await user.click(within(editor).getByRole('button', { name: '将 Anthropic 设为默认' }))
    await user.type(within(editor).getByLabelText('服务商名称'), ' 更新')
    await user.click(within(editor).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ name: '本地服务 更新', protocol: 'anthropic-messages' })))
  })

  it('在编辑抽屉标记清除密钥后，不再提示留空保留，撤销或取消均可恢复', async () => {
    const { user, api } = setup()
    await user.click(await screen.findByRole('button', { name: '本地服务更多操作' }))
    await user.click(screen.getByRole('menuitem', { name: '编辑' }))
    const drawer = within(screen.getByRole('dialog', { name: '编辑服务商' }))
    const key = drawer.getByLabelText('替换密钥')
    expect(key).toHaveAttribute('placeholder', '留空保留已存密钥')
    await user.click(drawer.getByRole('button', { name: '清除密钥' }))
    expect(drawer.getByText('保存后清除密钥。')).toBeVisible()
    expect(key).not.toHaveAttribute('placeholder', '留空保留已存密钥')
    await user.click(drawer.getByRole('button', { name: '保留已存密钥' }))
    expect(key).toHaveAttribute('placeholder', '留空保留已存密钥')
    await user.click(drawer.getByRole('button', { name: '清除密钥' }))
    await user.click(drawer.getByRole('button', { name: '取消' }))
    expect(api.saveProvider).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '清除密钥' })).toBeEnabled()
  })

  it('关闭同步抽屉保留服务商配置和已保存模型', async () => {
    const { api, user } = setup(true, true)
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await within(catalog).findByRole('checkbox', { name: '选择beta' })
    await user.click(within(catalog).getByRole('button', { name: '关闭本地服务 模型' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText('接口地址')).toHaveValue('http://127.0.0.1:1234/v1')
    expect(screen.getByText('测试模型', { exact: true })).toBeInTheDocument()
    expect(api.saveModel).not.toHaveBeenCalled()
  })

  it('修改连接失焦保存后重新同步使用最新配置', async () => {
    const { api, user } = setup()
    const address = await screen.findByLabelText('接口地址')
    await user.type(address, '/changed')
    expect(screen.getByRole('button', { name: '同步模型' })).toBeDisabled()
    await user.tab()
    await waitFor(() => expect(screen.getByRole('button', { name: '同步模型' })).toBeEnabled())
    expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://127.0.0.1:1234/v1/changed' }))
    await user.click(screen.getByRole('button', { name: '同步模型' }))
    await waitFor(() => expect(api.syncModels).toHaveBeenCalledWith('p1'))
  })

  it('已有密钥不填回输入，离开连接配置时自动保存替换密钥', async () => {
    const { api, user } = setup()
    const key = await screen.findByLabelText('替换密钥')
    expect(key).toHaveValue('')
    await user.type(key, 'synthetic-replacement')
    await user.click(screen.getByRole('tab', { name: '消息处理' }))
    await screen.findByRole('switch', { name: '数据清洗' })
    expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'synthetic-replacement' }))
    expect(screen.queryByRole('dialog', { name: '保存修改？' })).not.toBeInTheDocument()
  })

  it('协议保存失败后选回原协议，可直接返回且不停止任务', async () => {
    const { api, user, protocol, onClose } = await rejectProtocolChange()
    await user.click(protocol)
    await user.click(await screen.findByRole('option', { name: 'OpenAI Chat Completions' }))
    expect(screen.queryByRole('button', { name: '停止任务并重试' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '返回' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(api.saveProvider).toHaveBeenCalledTimes(1)
    expect(api.stopModelTasks).not.toHaveBeenCalled()
  })

  it('协议保存失败后可放弃修改并切换设置页，原协议仍可使用', async () => {
    const { api, user } = await rejectProtocolChange()
    await user.click(screen.getByRole('tab', { name: '消息处理' }))
    const dialog = await screen.findByRole('dialog', { name: '保存修改？' })
    await user.click(within(dialog).getByRole('button', { name: '放弃修改' }))
    await screen.findByRole('switch', { name: '数据清洗' })
    await user.click(screen.getByRole('tab', { name: '模型服务' }))
    expect((await screen.findByRole('combobox', { name: '连接协议' })).closest('.ant-select')).toHaveTextContent('OpenAI Chat Completions')
    expect(api.saveProvider).toHaveBeenCalledTimes(1)
    expect(api.stopModelTasks).not.toHaveBeenCalled()
  })

  it('协议保存失败后继续编辑保留选择，主动重试成功才离开', async () => {
    const { api, user, protocol, onClose } = await rejectProtocolChange()
    const back = screen.getByRole('button', { name: '返回' })
    await user.click(back)
    const dialog = await screen.findByRole('dialog', { name: '保存修改？' })
    await user.click(within(dialog).getByRole('button', { name: '继续编辑' }))
    expect(protocol.closest('.ant-select')).toHaveTextContent('OpenAI Responses')
    expect(onClose).not.toHaveBeenCalled()
    expect(api.saveProvider).toHaveBeenCalledTimes(1)
    await user.click(back)
    await user.click(within(await screen.findByRole('dialog', { name: '保存修改？' })).getByRole('button', { name: '保存并离开' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(api.saveProvider).toHaveBeenCalledTimes(2)
    expect(api.saveProvider).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: 'openai-responses' }))
    expect(api.stopModelTasks).not.toHaveBeenCalled()
  })

  it('同步模型同时标注上下文容量与 token 单位，未知容量不补零', async () => {
    const { api, user } = setup()
    vi.mocked(api.syncModels).mockResolvedValue([
      { id: 'large', label: '大容量模型', contextWindow: 500000 },
      { id: 'unknown', label: '未知容量模型' },
    ])
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = await screen.findByRole('dialog', { name: '本地服务 模型' })
    const capacity = await within(catalog).findByText('上下文 500,000 token')
    expect(capacity.closest('label')).toHaveTextContent('大容量模型')
    expect(within(catalog).getByRole('checkbox', { name: '选择未知容量模型' }).closest('label')).not.toHaveTextContent('token')
    await user.click(within(catalog).getByRole('button', { name: '取消' }))
    expect(api.saveModel).not.toHaveBeenCalled()
  })

  it('清除密钥立即保存，失败后可重试原操作', async () => {
    const { api, user } = setup()
    vi.mocked(api.saveProvider).mockRejectedValueOnce(new Error('保存失败，请重试。'))
    await user.click(await screen.findByRole('button', { name: '清除密钥' }))
    await user.click(await screen.findByRole('button', { name: '重试保存' }))
    await waitFor(() => expect(api.saveProvider).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.saveProvider).mock.lastCall?.[0]).toMatchObject({ id: 'p1', apiKey: null })
    await waitFor(() => expect(screen.getByLabelText('密钥')).toBeInTheDocument())
  })

  it('搜索结果全选后确认添加，未提供容量保留未知', async () => {
    const { api, user } = setup()
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await within(catalog).findByRole('checkbox', { name: '选择alpha' })
    await user.type(within(catalog).getByRole('textbox', { name: '搜索模型' }), 'beta')
    await user.click(within(catalog).getByRole('button', { name: '全选' }))
    expect(api.saveModel).not.toHaveBeenCalled()
    await user.click(within(catalog).getByRole('button', { name: '添加 1 项' }))
    await waitFor(() => expect(api.saveModel).toHaveBeenCalledTimes(1))
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ model: 'beta', contextWindow: null, maxTokens: null }))
    await waitFor(() => expect(catalog).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '同步模型' }))
    expect(await screen.findByRole('checkbox', { name: '选择alpha' })).toBeInTheDocument()
  })

  it('处理自动保存失败恢复原开关，重试提交原设置', async () => {
    const { api, user } = setup(false, false, true)
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '消息处理' }))
    vi.mocked(api.saveProcessing).mockRejectedValueOnce({ code: 'STORAGE_UNWRITABLE', action: '磁盘空间不足，请腾出空间后重试。' })
    const toggle = screen.getByRole('switch', { name: '数据清洗' })
    await user.click(toggle)
    const processingSetting = screen.getByRole('region', { name: '数据清洗' })
    expect(await within(processingSetting).findByRole('alert')).toHaveTextContent('磁盘空间不足，请腾出空间后重试。')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(within(processingSetting).getByRole('button', { name: '重试保存' }))
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'))
    expect(within(processingSetting).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(processingSetting).queryByRole('button', { name: '重试保存' })).not.toBeInTheDocument()
    expect(vi.mocked(api.saveProcessing).mock.calls[1][0]).toEqual({ ...defaultProcessing, clean: false })
  })

  it('读取设置失败后仍可切到数据存储，重试成功在原分类恢复目录并移除重试入口', async () => {
    const { api, user } = setup(false, false, true, new Error('offline'))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取设置')
    await user.click(screen.getByRole('tab', { name: '数据存储' }))
    expect(screen.getByRole('button', { name: '打开错误日志目录' })).toBeEnabled()
    expect(api.getStorage).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '重新读取设置' }))
    expect(await screen.findByRole('button', { name: '打开保存目录 D:\\Whomi' })).toBeVisible()
    expect(screen.getByRole('tab', { name: '数据存储', selected: true })).toBeVisible()
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新读取设置' })).not.toBeInTheDocument()
  })

  it('可用键盘打开当前保存目录，打开失败后可在原路径重试', async () => {
    const { api, user } = setup(false)
    await user.click(await screen.findByRole('tab', { name: '数据存储' }))
    const path = await screen.findByRole('button', { name: '打开保存目录 D:\\Whomi' })
    vi.mocked(api.openStorageDirectory).mockRejectedValueOnce({ code: 'STORAGE_OPEN_FAILED', action: '无法打开保存目录，请检查目录后重试。' })
    path.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('无法打开保存目录')
    await user.click(path)
    expect(api.openStorageDirectory).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.chooseStorage).not.toHaveBeenCalled()
    expect(api.relocateStorage).not.toHaveBeenCalled()
  })

  it('取消迁移不移动文件；失败保留目标，重试成功后提供重启', async () => {
    const { api, user } = setup(false)
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '数据存储' }))
    await user.click(await screen.findByRole('button', { name: '选择保存目录' }))
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(api.relocateStorage).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '选择保存目录' }))
    vi.mocked(api.relocateStorage).mockRejectedValueOnce(new Error('目标目录不可写，请重新选择。'))
    await user.click(screen.getByRole('button', { name: '确认迁移' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('发生未知错误')
    await user.click(screen.getByRole('button', { name: '重试迁移' }))
    await screen.findByRole('button', { name: '立即重启' })
    expect(screen.getByRole('button', { name: '返回' })).toBeDisabled()
    expect(screen.getByRole('tab', { name: '模型服务' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(await screen.findByRole('button', { name: '立即重启' }))
    expect(api.relocateStorage).toHaveBeenLastCalledWith('choice')
    expect(api.restart).toHaveBeenCalledTimes(1)
  })

  it('迁移失败且服务无法恢复时读取真实目录状态，关闭确认并提供重启', async () => {
    const { api, user } = setup(false)
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '数据存储' }))
    await user.click(await screen.findByRole('button', { name: '选择保存目录' }))
    vi.mocked(api.relocateStorage).mockRejectedValueOnce(Object.assign(new Error('保存目录未更改，请重新打开应用。'), { code: 'STORAGE_RESTORE_FAILED' }))
    vi.mocked(api.getStorage).mockResolvedValue({ path: 'D:\\Whomi', defaultPath: 'D:\\Whomi', restartRequired: true })
    await user.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByRole('button', { name: '立即重启' })
    expect(screen.queryByRole('dialog', { name: '迁移数据' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '当前保存目录' })).toBeInTheDocument()
    expect(screen.getByText('D:\\Whomi')).toBeInTheDocument()
    expect(screen.queryByText('数据已迁移，请重启 Whomi 继续使用。')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回' })).toBeDisabled()
    expect(screen.getByRole('tab', { name: '模型服务' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('button', { name: '立即重启' }))
    expect(api.restart).toHaveBeenCalledTimes(1)
  })

  it('部分模型已保存后失败，重试只添加剩余项', async () => {
    const { api, user } = setup()
    const originalSave = vi.mocked(api.saveModel).getMockImplementation()!
    vi.mocked(api.saveModel).mockImplementationOnce(originalSave).mockRejectedValueOnce(new Error('添加失败，请重试。'))
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await within(catalog).findByRole('checkbox', { name: '选择alpha' })
    await user.click(within(catalog).getByRole('button', { name: '全选' }))
    await user.click(within(catalog).getByRole('button', { name: '添加 3 项' }))
    await within(catalog).findByText('已添加 1 项。发生未知错误')
    expect(within(catalog).getByRole('button', { name: '移除alpha' })).toBeInTheDocument()
    expect(within(catalog).getByRole('checkbox', { name: '选择beta' })).toBeChecked()
    expect(within(catalog).getByRole('checkbox', { name: '选择gamma' })).toBeChecked()
    expect(within(catalog).getByRole('button', { name: '添加 2 项' })).toBeEnabled()
    await user.click(within(catalog).getByRole('button', { name: '重试剩余模型' }))
    await waitFor(() => expect(vi.mocked(api.saveModel).mock.calls.map(call => call[0].model)).toEqual(['alpha', 'beta', 'beta', 'gamma']))
    await waitFor(() => expect(catalog).not.toBeInTheDocument())
  })

  it('部分添加失败后取消剩余选择，关闭保留已保存模型', async () => {
    const { api, user } = setup()
    const originalSave = vi.mocked(api.saveModel).getMockImplementation()!
    vi.mocked(api.saveModel).mockImplementationOnce(originalSave).mockRejectedValueOnce(new Error('添加失败，请重试。'))
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await within(catalog).findByRole('checkbox', { name: '选择alpha' })
    await user.click(within(catalog).getByRole('button', { name: '全选' }))
    await user.click(within(catalog).getByRole('button', { name: '添加 3 项' }))
    await within(catalog).findByText('已添加 1 项。发生未知错误')
    await user.click(within(catalog).getByRole('button', { name: '取消' }))
    expect(vi.mocked(api.saveModel).mock.calls.map(([input]) => input.model)).toEqual(['alpha', 'beta'])
    expect(api.removeModel).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '同步模型' }))
    const reopened = screen.getByRole('dialog', { name: '本地服务 模型' })
    expect(await within(reopened).findByRole('button', { name: '移除alpha' })).toBeInTheDocument()
    expect(within(reopened).getByRole('checkbox', { name: '选择beta' })).not.toBeChecked()
    expect(within(reopened).getByRole('checkbox', { name: '选择gamma' })).not.toBeChecked()
  })

  it('部分添加失败后可取消一个余项，重试采用当前选择', async () => {
    const { api, user } = setup()
    const originalSave = vi.mocked(api.saveModel).getMockImplementation()!
    vi.mocked(api.saveModel).mockImplementationOnce(originalSave).mockRejectedValueOnce(new Error('添加失败，请重试。'))
    await user.click(await screen.findByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await within(catalog).findByRole('checkbox', { name: '选择alpha' })
    await user.click(within(catalog).getByRole('button', { name: '全选' }))
    await user.click(within(catalog).getByRole('button', { name: '添加 3 项' }))
    await within(catalog).findByText('已添加 1 项。发生未知错误')
    await user.click(within(catalog).getByRole('checkbox', { name: '选择beta' }))
    await user.click(within(catalog).getByRole('button', { name: '重试剩余模型' }))
    await waitFor(() => expect(catalog).not.toBeInTheDocument())
    expect(vi.mocked(api.saveModel).mock.calls.map(([input]) => input.model)).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('手动模型可保留未知容量，取消新建不保存且恢复焦点', async () => {
    const { api, user } = setup()
    const opener = await screen.findByRole('button', { name: '手动添加' })
    await user.click(opener)
    const editor = screen.getByRole('dialog', { name: '手动添加模型' })
    await user.type(within(editor).getByRole('textbox', { name: '模型标识' }), 'manual')
    await user.type(within(editor).getByRole('textbox', { name: '显示名称' }), '手动模型')
    expect(within(editor).getByRole('spinbutton', { name: '上下文长度' })).toHaveValue(null)
    await user.click(within(editor).getByRole('button', { name: '取消' }))
    expect(api.saveModel).not.toHaveBeenCalled()
    expect(opener).toHaveFocus()
    await user.click(opener)
    const next = screen.getByRole('dialog', { name: '手动添加模型' })
    await user.type(within(next).getByRole('textbox', { name: '模型标识' }), 'manual')
    await user.type(within(next).getByRole('textbox', { name: '显示名称' }), '手动模型')
    await user.click(within(next).getByRole('button', { name: '添加模型' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.saveModel).toHaveBeenCalledWith(expect.objectContaining({ model: 'manual', contextWindow: null, maxTokens: null }))
  })

  it('检测失败可重试，运行中模型移除需明确停止', async () => {
    const { api, user } = setup(true, true, true)
    vi.mocked(api.testModel).mockRejectedValueOnce({ code: 'INVALID_MODEL', action: '请检查模型标识后重试。' })
    await user.click(await screen.findByRole('button', { name: '检测测试模型' }))
    const notices = await screen.findByRole('region', { name: '异常提醒' })
    expect(within(notices).getByRole('alert')).toHaveTextContent('模型操作失败')
    await user.click(within(notices).getByRole('button', { name: '展开详情' }))
    expect(within(notices).getByText('请检查模型标识后重试。')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '检测测试模型' }))
    await screen.findByText('连接成功')
    vi.mocked(api.removeModel).mockRejectedValueOnce(Object.assign(new Error('任务运行中'), { code: 'MODEL_BUSY' }))
    await user.click(screen.getByRole('button', { name: '同步模型' }))
    const catalog = screen.getByRole('dialog', { name: '本地服务 模型' })
    await user.click(await within(catalog).findByRole('button', { name: '移除alpha' }))
    const retry = await within(catalog).findByRole('button', { name: '停止任务并重试' })
    expect(within(within(catalog).getByRole('region', { name: '异常提醒' })).getByRole('alert')).toHaveTextContent('无法移除模型')
    expect(api.stopModelTasks).not.toHaveBeenCalled()
    await user.click(retry)
    await waitFor(() => expect(api.removeModel).toHaveBeenCalledTimes(2))
    expect(api.stopModelTasks).toHaveBeenCalledWith(['m1'])
  })

  it('合并默认开启，关闭保留子选项，恢复只改变脱敏规则', async () => {
    const { api, user } = setup(false)
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '消息处理' }))
    expect(screen.getByText('已选 9/11 项')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '合并连续发言' })).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('switch', { name: '合并连续发言' }))
    expect(screen.queryByRole('spinbutton', { name: '合并时间窗口' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: '合并连续发言' }))
    expect(screen.getByRole('spinbutton', { name: '合并时间窗口' })).toHaveValue(180)
    expect(screen.getByRole('switch', { name: '智能去噪' })).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('button', { name: '增加合并时间窗口 1 秒' }))
    await user.click(screen.getByRole('checkbox', { name: '中国大陆' }))
    expect(screen.getByText('已选 5/11 项')).toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: '数据脱敏' }))
    await user.click(screen.getByRole('switch', { name: '数据脱敏' }))
    expect(screen.getByText('已选 5/11 项')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '恢复默认规则' }))
    await user.click(screen.getByRole('button', { name: '确认恢复' }))
    expect(screen.getByText('已选 9/11 项')).toBeInTheDocument()
    expect(vi.mocked(api.saveProcessing).mock.lastCall?.[0]).toEqual({ ...defaultProcessing, merge: true, mergeSeconds: 181 })
    const seconds = screen.getByRole('spinbutton', { name: '合并时间窗口' })
    expect(seconds).toHaveAccessibleDescription('秒')
    await user.clear(seconds); await user.type(seconds, '601'); await user.tab()
    expect(screen.getByText('请输入 1～600 的整数秒数。')).toBeInTheDocument()
    expect(seconds).toHaveAccessibleDescription('秒 请输入 1～600 的整数秒数。')
    expect(vi.mocked(api.saveProcessing).mock.lastCall?.[0].mergeSeconds).toBe(181)
  })

  it('调试关闭时显示运行中的桌面版本，保留预发布标识与构建编号', async () => {
    vi.stubGlobal('whomi', { appVersion: '0.1.12-pr.54.4+build.7' })
    try {
      const { api, user } = setup(false)
      await screen.findByRole('button', { name: '添加服务商' })
      await user.click(screen.getByRole('tab', { name: '关于 Whomi' }))
      expect(screen.getByText('版本 0.1.12-pr.54.4+build.7')).toBeVisible()
      expect(api.getDiagnostics).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('关于页保留项目仓库，调试默认关闭，开启后读取真实诊断并复制', async () => {
    const { api, user } = setup(false)
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '关于 Whomi' }))
    expect(await screen.findByText('言为心声　见微知著', { normalizer: text => text })).toBeVisible()
    expect(api.getDiagnostics).not.toHaveBeenCalled()
    await user.click(screen.getByRole('switch', { name: '调试模式' }))
    await screen.findByText('win32')
    const copy = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(screen.getByRole('button', { name: '复制诊断信息' }))
    expect(copy).toHaveBeenCalledWith(JSON.stringify({ version: '0.1.2', platform: 'win32', entries: [] }, null, 2))
    expect(screen.getByRole('link', { name: /项目仓库/ })).toHaveAttribute('href', 'https://github.com/StarryJia/whomi')
    expect(screen.queryByRole('button', { name: '第三方声明' })).not.toBeInTheDocument()
  })

  it('诊断刷新可用键盘操作，读取中保留上次结果，失败后可原位重试', async () => {
    const { api, user } = setup(false, false, true)
    await user.click(await screen.findByRole('tab', { name: '关于 Whomi' }))
    await user.click(screen.getByRole('switch', { name: '调试模式' }))
    const copy = await screen.findByRole('button', { name: '复制诊断信息' })
    const refresh = screen.getByRole('button', { name: '重新读取诊断信息' })
    await user.click(copy)
    expect(await screen.findByText('已复制。')).toBeVisible()
    await user.tab()
    expect(refresh).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('重新读取诊断信息')
    let fail!: () => void
    vi.mocked(api.getDiagnostics)
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new TypeError('private error')) }))
      .mockResolvedValueOnce({ version: '0.1.3', platform: 'win32', entries: [] })
    await user.keyboard('{Enter}')
    expect(refresh).toHaveAttribute('aria-busy', 'true')
    expect(copy).toBeDisabled()
    expect(screen.getByText('win32')).toBeVisible()
    expect(screen.queryByText('已复制。')).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(api.getDiagnostics).toHaveBeenCalledTimes(2)
    fail()
    expect(await screen.findByRole('alert')).toHaveTextContent('发生未知错误')
    expect(refresh).toHaveFocus()
    await user.keyboard(' ')
    expect(await screen.findByText('0.1.3')).toBeVisible()
    expect(copy).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('数据存储提供唯一日志目录入口，恢复权限后可重试', async () => {
    const { api, user } = setup(false, false, true)
    vi.mocked(api.openErrorLogDirectory)
      .mockRejectedValueOnce({ code: 'ERROR_LOG_UNWRITABLE', action: '请检查日志目录权限后重试。' })
      .mockResolvedValueOnce({ path: 'C:\\Apps\\Whomi\\logs', missedRecords: 2 })
    await screen.findByRole('button', { name: '添加服务商' })
    await user.click(screen.getByRole('tab', { name: '关于 Whomi' }))
    expect(screen.queryByRole('button', { name: /日志/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: '数据存储' }))
    const logs = screen.getByRole('button', { name: '打开错误日志目录' })
    const issueForm = screen.getByRole('link', { name: '创建问题工单' })
    expect(issueForm).toHaveAttribute('href', 'https://github.com/StarryJia/whomi/issues/new?template=bug_report.md')
    expect(issueForm).toHaveAttribute('target', '_blank')
    expect(screen.getAllByRole('button', { name: /日志/ })).toEqual([logs])
    await user.click(logs)
    expect(await screen.findByRole('alert')).toHaveTextContent('请检查日志目录权限后重试。')
    await user.click(logs)
    expect(await screen.findByText(/2 条错误日志未保存/)).toBeVisible()
    expect(vi.mocked(api.openErrorLogDirectory).mock.calls).toEqual([[], []])
    expect(api.getDiagnostics).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('桌面接口可用时从数据存储定位本次运行日志，工单说明指向导出的 JSONL 文件', async () => {
    const openBootLog = vi.fn().mockRejectedValueOnce(new TypeError('private error')).mockResolvedValue(undefined)
    vi.stubGlobal('whomi', { operationDiagnostics: { openBootLog } })
    try {
      const { api, user } = setup(false, false, true)
      await user.click(await screen.findByRole('tab', { name: '数据存储' }))
      const open = screen.getByRole('button', { name: '定位本次运行日志' })
      await user.click(open)
      expect(await screen.findByRole('alert')).toHaveTextContent('发生未知错误')
      await user.click(open)
      expect(openBootLog).toHaveBeenCalledTimes(2)
      expect(api.openErrorLogDirectory).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
      await user.click(screen.getByRole('button', { name: '创建问题工单说明' }))
      const help = await screen.findByRole('tooltip')
      expect(help).toHaveTextContent('logs/whomi.jsonl')
      expect(help).toHaveTextContent('定位本次操作日志')
      expect(help).toHaveTextContent('定位本次运行日志')
      expect(help).toHaveTextContent('文件资源管理器会选中导出的 .jsonl 文件')
    } finally { vi.unstubAllGlobals() }
  })

  it('服务商编辑图片失败保留表单，正确图片随显式保存提交', async () => {
    const { api, user } = setup()
    await user.click(await screen.findByRole('button', { name: '本地服务更多操作' }))
    await user.click(screen.getByRole('menuitem', { name: '编辑' }))
    const editor = screen.getByRole('dialog', { name: '编辑服务商' })
    const image = within(editor).getByLabelText(/服务商图片/)
    await user.upload(image, new File([new Uint8Array(1024 * 1024 + 1)], 'large.png', { type: 'image/png' }))
    await within(editor).findByText('请选择不超过 1 MB 的图片。')
    expect(api.saveProvider).not.toHaveBeenCalled()
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='), character => character.charCodeAt(0))
    await user.upload(image, new File([png], 'example.png', { type: 'image/png' }))
    await within(editor).findByAltText('已选服务商图片')
    await user.click(within(editor).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ image: expect.stringMatching(/^data:image\/png;base64,/) })))
  })
})
