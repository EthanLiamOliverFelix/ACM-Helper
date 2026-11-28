import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useProblemStore } from './problemStore'
import { useWorkbenchStore } from './workbenchStore'
import { useTextFileStore } from './textFileStore'
import { useProblemSetStore } from './problemSetStore'
import type { Problem } from '../types'

const mocks = vi.hoisted(() => ({invoke: vi.fn()}))
vi.mock('@tauri-apps/api/core', () => ({invoke: mocks.invoke}))
vi.mock('../diagnostics', () => ({ withOjDiagnostic: (_platform: string, _operation: string, task: () => Promise<unknown>) => task() }))
vi.mock('../dataCenter', () => ({getDataCenterValue: (_key: string, fallback: unknown) => fallback, saveDataCenterValue: vi.fn(async () => {})}))
vi.mock('./settingsStore', () => ({useSettingsStore: () => ({codeTemplates:{cpp:'// template',python:'# template',java:'// template'}})}))

const problem: Problem = {platform:'luogu', id:'P1596', title:'Lake Counting', tags:[], description:'statement', contentFormat:'markdown'}
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  mocks.invoke.mockImplementation(async command => command === 'load_problem_draft' ? null : command === 'save_draft' ? 'F:\\data-center\\solutions\\P1596.cpp' : undefined)
  setActivePinia(createPinia())
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('problem draft creation workflow', () => {
  it.each(['catalog', 'explorer'] as const)('reuses the same file tab when opening from %s first', async first => {
    const workbench = useWorkbenchStore()
    const store = useProblemStore()
    const path = 'F:/solutions/P1596 Lake Counting.cpp'
    const file = { platform: 'luogu' as const, problemId: problem.id, title: problem.title, path, language: 'cpp' as const, createdAt: 0, unbound: false, statementMarkdown: '' }
    mocks.invoke.mockImplementation(async command => {
      if (command === 'load_problem_draft') return { path, code: 'saved code' }
      if (command === 'read_workspace_file') return 'saved code'
    })
    if (first === 'catalog') await workbench.openProblem({ ...problem })
    else await workbench.openDraftFile(file)
    store.updateCode('unsaved edits')

    if (first === 'catalog') await workbench.openDraftFile({ ...file, path: path.toUpperCase().replace(/\//g, '\\') })
    else await workbench.openProblem({ ...problem })

    expect(workbench.groups.flatMap(group => group.tabs)).toHaveLength(1)
    expect(workbench.activeTab?.title).toBe('P1596 Lake Counting.cpp')
    expect(store.currentCode).toBe('unsaved edits')
    expect(store.draftDirty).toBe(true)
  })

  it('keeps different files bound to the same problem as separate tabs', async () => {
    const workbench = useWorkbenchStore()
    const file = { platform: 'luogu' as const, problemId: problem.id, title: problem.title, language: 'cpp' as const, createdAt: 0, unbound: false, statementMarkdown: '' }
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_workspace_file' ? args.path : undefined)
    await workbench.openDraftFile({ ...file, path: 'F:/solutions/a.cpp' })
    await workbench.openDraftFile({ ...file, path: 'F:/solutions/b.cpp' })
    expect(workbench.groups[0].tabs.map(tab => tab.title)).toEqual(['a.cpp', 'b.cpp'])
  })

  it('associates the newly saved file with the already open catalog tab', async () => {
    const workbench = useWorkbenchStore()
    const store = useProblemStore()
    await workbench.openProblem({ ...problem })
    store.updateCode('new draft')
    await vi.advanceTimersByTimeAsync(500)
    const path = store.draftPath
    expect(path).toBeTruthy()
    const original = workbench.activeTab
    await workbench.openDraftFile({
      platform: 'luogu', problemId: problem.id, title: problem.title, path, language: 'cpp', createdAt: 0, unbound: false, statementMarkdown: '',
    })
    expect(workbench.activeTab).toBe(original)
    expect(workbench.groups[0].tabs).toHaveLength(1)
    expect(workbench.activeTab?.title).toBe('P1596.cpp')
  })

  it('reconciles old saved tabs for a single physical file on restore', async () => {
    const workbench = useWorkbenchStore()
    const path = 'F:/solutions/P1596.cpp'
    const file = { platform: 'luogu' as const, problemId: problem.id, title: problem.title, path, language: 'cpp' as const, createdAt: 0, unbound: false, statementMarkdown: '' }
    const context = { platform: 'luogu' as const, problemId: problem.id, title: problem.title, language: 'cpp' as const }
    const group = workbench.groups[0]
    group.tabs = [
      { id: 'catalog', kind: 'code', title: 'Lake Counting.cpp', context: { ...context, kind: 'problem', contextId: 'problem:luogu:P1596' } },
      { id: 'explorer', kind: 'code', title: 'P1596.cpp', context: { ...context, kind: 'local-file', contextId: 'file:p1596', path } },
    ]
    group.activeTabId = 'catalog'
    mocks.invoke.mockImplementation(async command => {
      if (command === 'load_problem_draft') return { path, code: 'saved code' }
      if (command === 'get_workspace_draft_info') return file
      if (command === 'read_workspace_file') return 'saved code'
      if (command === 'list_drafts') return []
    })
    await workbench.restore()
    expect(group.tabs.map(tab => tab.id)).toEqual(['explorer'])
    expect(workbench.activeTab?.title).toBe('P1596.cpp')
    expect(useProblemStore().currentCode).toBe('saved code')
  })

  it('activates an already opened code tab without showing a loading placeholder', async () => {
    const workbench = useWorkbenchStore()
    const store = useProblemStore()
    const file = (name: string) => ({ platform: 'local' as const, problemId: name, title: name, language: 'cpp' as const, path: `F:/project/${name}.cpp`, createdAt: 0, unbound: true, statementMarkdown: '' })
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_workspace_file' ? args.path : undefined)
    await workbench.openDraftFile(file('a'))
    await workbench.openDraftFile(file('b'))
    const tab = workbench.groups[0].tabs[0]!
    const activation = workbench.activateTab('group-1', tab.id)
    expect(tab.loading).toBe(false)
    expect(store.currentCode).toBe('F:/project/a.cpp')
    await activation
    await workbench.openDraftFile(file('b'))
    expect(workbench.groups[0].tabs).toHaveLength(2)
    expect(store.currentCode).toBe('F:/project/b.cpp')
  })

  it('switches loaded files synchronously, preserving code, tests and breakpoints while checking disk in the background', async () => {
    const store = useProblemStore()
    const file = (name: string) => ({ platform: 'local' as const, problemId: name, title: name, language: 'cpp' as const, path: `F:/project/${name}.cpp`, createdAt: 0, unbound: true, statementMarkdown: '' })
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_workspace_file' ? `code:${args.path}` : undefined)
    await store.openDraftFile(file('a'))
    store.breakpoints = [3]
    store.testCases[0]!.input = 'test input'
    await store.openDraftFile(file('b'))
    expect(store.tryActivateCachedWorkspace({ platform: 'local', problemId: 'a', language: 'cpp', path: 'F:/project/a.cpp' })).toBe(true)
    expect(store.currentCode).toBe('code:F:/project/a.cpp')
    expect(store.breakpoints).toEqual([3])
    expect(store.testCases[0]!.input).toBe('test input')
    expect(store.draftPath).toBe('F:/project/a.cpp')
    await Promise.resolve()
  })

  it('does not block a cached switch on saving and never applies an old save to the new file', async () => {
    const store = useProblemStore()
    const file = (name: string) => ({ platform: 'local' as const, problemId: name, title: name, language: 'cpp' as const, path: `F:/project/${name}.cpp`, createdAt: 0, unbound: true, statementMarkdown: '' })
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_workspace_file' ? `code:${args.path}` : undefined)
    await store.openDraftFile(file('a'))
    await store.openDraftFile(file('b'))
    store.updateCode('edited b')
    let finish!: () => void
    mocks.invoke.mockImplementation((command, args) => command === 'save_workspace_file' ? new Promise<void>(resolve => { finish = resolve }) : Promise.resolve(`code:${args.path}`))
    expect(store.tryActivateCachedWorkspace({ platform: 'local', problemId: 'a', language: 'cpp', path: 'F:/project/a.cpp' })).toBe(true)
    expect(store.currentCode).toBe('code:F:/project/a.cpp')
    store.updateCode('edited a')
    finish()
    await Promise.resolve()
    await Promise.resolve()
    expect(store.currentCode).toBe('edited a')
    expect(store.draftPath).toBe('F:/project/a.cpp')
    expect(store.draftDirty).toBe(true)
    expect(mocks.invoke).toHaveBeenCalledWith('save_workspace_file', { path: 'F:/project/b.cpp', code: 'edited b' })
  })

  it('updates clean cached code after an external disk change without blocking the initial display', async () => {
    const store = useProblemStore()
    const file = (name: string) => ({ platform: 'local' as const, problemId: name, title: name, language: 'cpp' as const, path: `F:/project/${name}.cpp`, createdAt: 0, unbound: true, statementMarkdown: '' })
    mocks.invoke.mockResolvedValue('before')
    await store.openDraftFile(file('a'))
    await store.openDraftFile(file('b'))
    mocks.invoke.mockResolvedValue('external edit')
    store.tryActivateCachedWorkspace({ platform: 'local', problemId: 'a', language: 'cpp', path: 'F:/project/a.cpp' })
    expect(store.currentCode).toBe('before')
    await Promise.resolve()
    expect(store.currentCode).toBe('external edit')
  })

  it.each(['codeforces', 'atcoder', 'luogu'] as const)('preserves the open statement and draft when browsing the %s catalog', async platform => {
    const store = useProblemStore()
    await store.selectProblem({...problem})
    store.currentPlatform = 'luogu'
    store.problems = [problem, {platform:'codeforces',id:'1A',title:'Theatre Square',tags:[]}, {platform:'atcoder',id:'abc001_a',title:'A',tags:[]}]
    store.updateCode('int main() {return 0;}')
    const opened = store.currentProblem
    await store.setPlatform(platform)
    expect(store.currentPlatform).toBe(platform)
    expect(store.currentProblem).toBe(opened)
    expect(store.currentProblem?.description).toBe('statement')
    expect(store.currentCode).toBe('int main() {return 0;}')
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.invoke).toHaveBeenCalledWith('save_draft', {platform:'luogu',problemId:'P1596',problemTitle:'Lake Counting',language:'cpp',code:'int main() {return 0;}'})
  })

  it('only shows a template when opening an unsaved problem, then creates on the first edit', async () => {
    const store = useProblemStore()
    await store.selectProblem({...problem})
    expect(store.currentCode).toBe('// template')
    expect(store.draftPath).toBe('')
    const editorKey = store.editorDocumentKey
    await store.persistDraft()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_draft')).toBe(false)
    store.updateCode('int main() {}')
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.invoke).toHaveBeenCalledWith('save_draft', {platform:'luogu',problemId:'P1596',problemTitle:'Lake Counting',language:'cpp',code:'int main() {}'})
    expect(store.draftPath).toBe('F:\\data-center\\solutions\\P1596.cpp')
    expect(store.editorDocumentKey).toBe(editorKey)
    store.updateCode('int main() {return 0;}')
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.invoke).toHaveBeenCalledWith('save_workspace_file', {path:store.draftPath,code:'int main() {return 0;}'})
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'save_draft')).toHaveLength(1)
  })
  it.each(['int main() {}', ''])('reuses a renamed external bound file, including an empty saved file', async code => {
    const path = 'D:\\external-project\\renamed.cpp'
    mocks.invoke.mockImplementation(async command => command === 'load_problem_draft' ? {path,code} : undefined)
    const store = useProblemStore()
    await store.selectProblem({...problem})
    expect(store.currentCode).toBe(code)
    expect(store.draftPath).toBe(path)
    expect(store.draftSaveStatus).toBe('saved')
    store.updateCode('edited')
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.invoke).toHaveBeenCalledWith('save_workspace_file', {path,code:'edited'})
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_draft')).toBe(false)
  })
  it('does not create files when switching between untouched problems', async () => {
    const store = useProblemStore()
    await store.selectProblem({...problem})
    await store.selectProblem({...problem,id:'P1000'})
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_draft' || command === 'save_workspace_file')).toBe(false)
  })
})


describe('code-first navigation', () => {
  function frames() {
    const callbacks = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callbacks.set(++id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => callbacks.delete(frame))
    return async () => {
      const pending = [...callbacks.values()]
      callbacks.clear()
      pending.forEach(callback => callback(16))
      await vi.advanceTimersByTimeAsync(0)
    }
  }
  it('opens an uncached set problem before any network request and only fetches the clicked statement', async () => {
    const paint = frames()
    const store = useProblemStore()
    const sets = useProblemSetStore()
    const workbench = useWorkbenchStore()
    sets.activeSet!.problems = ['1A', '1B'].map(id => ({ platform: 'codeforces', id, title: id, tags: [], addedAt: 1 }))
    let finish!: (value: Problem) => void
    mocks.invoke.mockImplementation(command => command === 'fetch_problem_detail_cf'
      ? new Promise<Problem>(resolve => { finish = resolve }) : Promise.resolve(null))

    await sets.openProblem(sets.activeSet!.problems[0]!)
    expect(store.currentProblem?.id).toBe('1A')
    expect(workbench.groups[0].tabs.some(tab => tab.context?.problemId === '1A')).toBe(true)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'import_problem_url' || command === 'fetch_problem_detail_cf')).toBe(false)

    await paint()
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'fetch_problem_detail_cf')).toEqual([
      ['fetch_problem_detail_cf', { problemId: '1A' }],
    ])
    finish({ id: '1A', title: 'Theatre Square', platform: 'codeforces', tags: [], contentFormat: 'html', description: '<p>Statement</p>', input: 'Input', output: 'Output', samples: [{ input: '1', output: '2' }] })
    for (let index = 0; index < 8; index++) await Promise.resolve()
    expect(store.currentProblem?.description).toBe('<p>Statement</p>')
    expect(store.importedProblems[0]?.description).toBe('<p>Statement</p>')
  })
  it('reuses a rich statement from imports even when the catalog has only metadata', async () => {
    const paint = frames()
    const store = useProblemStore()
    const reference = { id: '1A', title: 'Theatre Square', platform: 'codeforces' as const, tags: [], url: 'https://codeforces.com/problemset/problem/1/A' }
    store.problems = [{ ...reference }]
    store.importedProblems = [{ ...reference, contentFormat: 'html', description: '<p>Cached</p>', input: 'Input', output: 'Output', samples: [{ input: '1', output: '2' }] }]
    await store.openRecommendedProblem(reference)
    await paint()
    expect(store.currentProblem?.description).toBe('<p>Cached</p>')
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'fetch_problem_detail_cf' || command === 'import_problem_url')).toBe(false)
  })
  it('fills set metadata from cached problems without fetching every missing entry', async () => {
    const store = useProblemStore()
    const sets = useProblemSetStore()
    sets.activeSet!.problems = ['1A', '1B'].map(id => ({ platform: 'codeforces', id, title: id, tags: [], addedAt: 1 }))
    store.importedProblems = [{ id: '1A', title: 'Theatre Square', platform: 'codeforces', tags: ['math'], rating: 1000 }]
    await sets.enrichSetMetadata(sets.activeSetId, { fetchMissing: false })
    expect(sets.activeSet!.problems[0]?.tags).toEqual(['math'])
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
  it('shows code before restoring tests or requesting the remote statement', async () => {
    const paint = frames()
    const store = useProblemStore()
    const target: Problem = { ...problem, description: undefined, samples: [{ input: '1', output: '2' }] }
    let finish!: (value: Problem) => void
    mocks.invoke.mockImplementation((command: string) => command === 'load_problem_draft'
      ? Promise.resolve({ path: 'F:/a.cpp', code: 'loaded code' })
      : command === 'import_problem_url' ? new Promise<Problem>(resolve => { finish = resolve }) : Promise.resolve())
    await store.selectProblem(target, { waitForDetail: false })
    expect(store.currentCode).toBe('loaded code')
    expect(store.isLoadingTests).toBe(true)
    expect(store.testCases).toEqual([])
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'import_problem_url')).toBe(false)
    await paint()
    expect(store.testCases[0]?.input).toBe('1')
    expect(store.isLoadingTests).toBe(false)
    expect(store.isLoadingDetail).toBe(true)
    finish({ ...target, description: 'downloaded statement', contentFormat: 'markdown' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(store.currentProblem?.description).toBe('downloaded statement')
  })
  it('cancels stale restoration and requests when switching again before the first paint', async () => {
    const paint = frames()
    const store = useProblemStore()
    mocks.invoke.mockImplementation(async (command: string, args) => command === 'import_problem_url'
      ? { ...problem, id: args.url.split('/').pop(), description: 'downloaded' } : null)
    await store.selectProblem({ ...problem, id: 'P1000', description: undefined, samples: [{ input: 'old', output: '' }] }, { waitForDetail: false })
    await store.selectProblem({ ...problem, id: 'P1001', description: undefined, samples: [{ input: 'new', output: '' }] }, { waitForDetail: false })
    await paint()
    expect(store.currentProblem?.id).toBe('P1001')
    expect(store.testCases[0]?.input).toBe('new')
    const requests = mocks.invoke.mock.calls.filter(([command]) => command === 'import_problem_url')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.[1].url).toContain('P1001')
  })
  it('restores cached edits instead of replacing them with delayed sample data', async () => {
    const paint = frames()
    const store = useProblemStore()
    await store.selectProblem({ ...problem }, { waitForDetail: false })
    await paint()
    store.testCases[0]!.input = 'edited sample'
    await store.selectProblem({ ...problem, id: 'P1000' }, { waitForDetail: false })
    expect(store.tryActivateCachedWorkspace({ platform: 'luogu', problemId: 'P1596', language: 'cpp' })).toBe(true)
    await paint()
    expect(store.currentProblem?.id).toBe('P1596')
    expect(store.testCases[0]?.input).toBe('edited sample')
    expect(store.isLoadingTests).toBe(false)
  })
  it('opens a different uncached file while the old file save is still pending', async () => {
    const store = useProblemStore()
    const file = (name: string) => ({ platform: 'local' as const, problemId: name, title: name, language: 'cpp' as const, path: `F:/project/${name}.cpp`, createdAt: 0, unbound: true, statementMarkdown: '' })
    mocks.invoke.mockImplementation(async (command, args) => command === 'read_workspace_file' ? args.path : undefined)
    await store.openDraftFile(file('a'))
    store.updateCode('edited a')
    let finish!: () => void
    mocks.invoke.mockImplementation((command, args) => command === 'save_workspace_file'
      ? new Promise<void>(resolve => { finish = resolve }) : Promise.resolve(args.path))
    await store.openDraftFile(file('b'))
    expect(store.currentCode).toBe('F:/project/b.cpp')
    expect(mocks.invoke).toHaveBeenCalledWith('save_workspace_file', { path: 'F:/project/a.cpp', code: 'edited a' })
    finish()
    await Promise.resolve(); await Promise.resolve()
    expect(store.draftPath).toBe('F:/project/b.cpp')
  })
})


describe('renaming an open text file to source code', () => {
  function metadata(path: string, language = 'cpp') {
    return { platform: 'local', problemId: 'local_renamed', title: 'C', language, path, createdAt: 0, unbound: true, statementMarkdown: '' }
  }
  it('converts the active tab in place and retains unsaved content', async () => {
    const workbench = useWorkbenchStore()
    const files = useTextFileStore()
    workbench.openTextFile('F:/project/C.txt')
    const doc = files.document('F:/project/C.txt')
    doc.loaded = true
    doc.original = 'original'
    doc.text = 'int main(){return 0;}'
    mocks.invoke.mockImplementation(async (command, args) => command === 'get_workspace_draft_info' ? metadata(args.path) : command === 'list_drafts' ? [] : undefined)
    await workbench.workspacePathChanged('F:/project/C.txt', 'F:/project/C.cpp')
    const group = workbench.groups[0]!
    expect(group.tabs).toHaveLength(1)
    expect(group.tabs[0]!.kind).toBe('code')
    expect(group.tabs[0]!.context?.language).toBe('cpp')
    expect(group.activeTabId).toBe(group.tabs[0]!.id)
    expect(group.tabs[0]!.loading).toBe(false)
    const store = useProblemStore()
    expect(store.currentCode).toBe(doc.text)
    expect(store.draftPath).toBe('F:/project/C.cpp')
    expect(store.draftDirty).toBe(true)
    await store.persistDraft()
    expect(mocks.invoke).toHaveBeenCalledWith('save_workspace_file', { path: 'F:/project/C.cpp', code: doc.text })
  })
  it('converts an inactive tab without changing the selected file', async () => {
    const workbench = useWorkbenchStore()
    workbench.openTextFile('F:/project/C.txt')
    workbench.openTextFile('F:/project/D.txt')
    const selected = workbench.groups[0]!.activeTabId
    mocks.invoke.mockImplementation(async (command, args) => command === 'get_workspace_draft_info' ? metadata(args.path, 'python') : undefined)
    await workbench.workspacePathChanged('F:/project/C.txt', 'F:/project/C.PY')
    expect(workbench.groups[0]!.tabs[0]!.kind).toBe('code')
    expect(workbench.groups[0]!.tabs[0]!.context?.language).toBe('python')
    expect(workbench.groups[0]!.activeTabId).toBe(selected)
  })
  it('changes a code tab back to text when its source extension is removed', async () => {
    const workbench = useWorkbenchStore()
    workbench.groups[0]!.tabs = [{ id: 'code:c', kind: 'code', title: 'C.cpp', context: { kind: 'local-file', contextId: 'file:c', platform: 'local', problemId: 'c', title: 'C', language: 'cpp', path: 'F:/C.cpp' } }]
    workbench.groups[0]!.activeTabId = 'code:c'
    await workbench.workspacePathChanged('F:/C.cpp', 'F:/C.txt')
    const tab = workbench.groups[0]!.tabs[0]!
    expect(tab.kind).toBe('text')
    expect(tab.context).toBeUndefined()
    expect(tab.path).toBe('F:/C.txt')
    expect(workbench.groups[0]!.activeTabId).toBe(tab.id)
  })
})


describe('CPH code freshness', () => {
  it('submits the edited code on the next run and replaces the previous compile error', async () => {
    const store = useProblemStore()
    const file = { platform: 'local' as const, problemId: 'fresh', title: 'fresh', language: 'cpp' as const, path: 'F:/fresh.cpp', createdAt: 0, unbound: true, statementMarkdown: '' }
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_workspace_file') return 'broken code'
      if (command === 'run_code') return { success: args.code === 'int main(){return 0;}', stdout: '', stderr: args.code === 'broken code' ? 'previous error' : '', compileFailed: args.code === 'broken code', exitCode: 0, durationMs: 1, timedOut: false }
    })
    await store.openDraftFile(file)
    store.addTestCase()
    const id = store.testCases[0]!.id
    await store.runTestCase(id)
    expect(store.runResult?.stderr).toBe('previous error')
    store.updateCode('int main(){return 0;}')
    await store.runTestCase(id)
    expect(store.runSequence).toBe(2)
    expect(store.runResult?.stderr).toBe('')
    expect(store.runResult?.compileFailed).toBe(false)
    const requests = mocks.invoke.mock.calls.filter(([command]) => command === 'run_code')
    expect(requests.map(([, args]) => args.code)).toEqual(['broken code', 'int main(){return 0;}'])
  })
})
