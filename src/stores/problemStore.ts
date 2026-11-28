import { defineStore } from 'pinia'
import { afterPaint, waitForPaint } from '../utils/afterPaint'
import { qojProblemUrl, isQojPlaceholderTitle } from '../utils/qoj'
import { ref, computed, reactive, onScopeDispose } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Problem, Language, Platform, Submission, Verdict, RunResult, DebugResult, DebugSessionState, ToolchainInfo, DraftFileInfo, LuoguProblemPage, LuoguTag, LocalTestCase, LuoguRecordDetail, QojArchivePage, QojArchiveEntry, QojArchiveProblem, QojProblemPage } from '../types'
import { useLearningStore } from './learningStore'
import { useSettingsStore } from './settingsStore'
import { useWorkbenchStore } from './workbenchStore'
import { selectWorkbenchResult } from '../utils/runDiagnostics'
import { getDataCenterValue, saveDataCenterValue } from '../dataCenter'
import { withOjDiagnostic } from '../diagnostics'
import { normalizeOutput } from '../utils/outputDiff'
import { compareCodeforcesProblems } from '../utils/problemSort'
import { statementError } from '../utils/statementIntegrity'
import { isLuoguJudging, luoguSubmissionVerdicts as luoguVerdicts, resolveLuoguRecordVerdict } from '../utils/luoguSubmission'

export const useProblemStore = defineStore('problem', () => {
  type CatalogCache = { version: 1; updatedAt: number; cf: Problem[]; luogu: Problem[]; atcoder?: Problem[]; luoguTotal: number; luoguPerPage: number; luoguTags: LuoguTag[] }
  type QojArchiveCache = { version: 4; pages: Record<string, QojArchivePage> }
  // ── 认证状态 ──
  const isLoggedIn = ref(false)
  const luoguLoggedIn = ref(false)
  const cfAccount = ref('')
  const luoguAccount = ref('')
  const atcoderLoggedIn = ref(false)
  const qojLoggedIn = ref(false)
  const atcoderAccount = ref('')
  const qojAccount = ref('')
  const isRefreshingAccounts = ref(false)
  const isCfLoginOpening = ref(false)
  const isLuoguLoginOpening = ref(false)
  const isAtcoderLoginOpening = ref(false)
  const isQojLoginOpening = ref(false)
  let qojAccountCheckSequence = 0
  const activeView = ref<'workspace' | 'learning' | 'ai'>('workspace')
  const showProblemTags = ref(getDataCenterValue('show-problem-tags', false))
  const isLoading = ref(false)
  const error = ref<string | null>(null)

  // ── 业务状态 ──
  const problems = ref<Problem[]>([])
  const importedProblems = ref<Problem[]>([])
  const importUrl = ref('')
  const isImporting = ref(false)
  const qojArchivePage = ref<QojArchivePage | null>(null)
  const qojArchiveHistory = ref<QojArchivePage[]>([])
  const qojSelectedContest = ref<QojArchiveEntry | null>(null)
  const isLoadingQojArchive = ref(false)
  const currentPlatform = ref<Platform>('codeforces')
  const currentProblem = ref<Problem | null>(null)
  const currentCode = ref<string>('')
  const currentLanguage = ref<Language>('cpp')
  const submissions = ref<Submission[]>([])
  const isSubmitting = ref(false)
  // Statement requests may overlap when the user switches tabs quickly. Keep
  // loading state per problem so an older request cannot cover the newly
  // selected code or statement with its placeholder.
  const detailLoadCounts = ref<Record<string, number>>({})
  const currentProblemKey = computed(() => currentProblem.value
    ? `${currentProblem.value.platform}:${currentProblem.value.id.toUpperCase()}`
    : '')
  const isLoadingDetail = computed(() => (detailLoadCounts.value[currentProblemKey.value] ?? 0) > 0)
  const isRunning = ref(false)
  const runSequence = ref(0)
  const runResult = ref<RunResult | null>(null)
  const debugResult = ref<DebugResult | null>(null)
  const isDebugging = ref(false)
  const breakpoints = ref<number[]>([])
  const runnerMode = ref<'run' | 'debug'>('run')
  const debugSession = ref<DebugSessionState | null>(null)
  const debugInput = ref('')
  const watchExpressions = ref<string[]>([])
  const debugError = ref('')
  const toolchains = ref<ToolchainInfo[]>([])
  const runInput = ref('')
  const testCases = ref<LocalTestCase[]>([])
  const isLoadingTests = ref(false)
  const isPreparingStatement = ref(false)
  let testsReady = true
  let secondarySequence = 0
  let cancelSecondary: (() => void) | undefined
  onScopeDispose(() => cancelSecondary?.())
  const allTestRunSummary = ref<null | { status: 'running' | 'passed' | 'failed'; text: string }>(null)
  const activeTestCaseId = ref('')
  const draftPath = ref('')
  const localStatement = ref('')
  const contextFileName = computed(() => {
    const localName = draftPath.value.split(/[\\/]/).pop()
    if (localName) return localName
    if (!currentProblem.value) return '未打开文件'
    const ext = currentLanguage.value === 'python' ? 'py' : currentLanguage.value === 'java' ? 'java' : 'cpp'
    return `${currentProblem.value.id}.${ext}`
  })
  const draftSaveStatus = ref<'template' | 'saved' | 'saving' | 'error'>('template')
  const draftDirty = ref(false)
  const isFormatting = ref(false)
  const formatError = ref('')
  const draftFiles = ref<DraftFileInfo[]>([])
  const luoguCaptchaImage = ref('')
  const luoguCaptcha = ref('')
  const luoguCaptchaProblemId = ref('')
  const cfManualConfirmation = ref<null | { submissionId: string; platform: 'codeforces' | 'atcoder' | 'qoj'; problemId: string; title: string; tags: string[]; language: Language; code: string }>(null)
  let luoguPendingPayload: { problemId: string; code: string; language: Language; tags: string[]; languageId: number; enableO2: boolean } | null = null
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  // 切题、打开本地文件和切换语言都涉及“保存旧草稿 → 更换标识 →
  // 读取新草稿”。串行执行可避免快速点击时较慢的旧读取覆盖新题代码。
  let workspaceTransition: Promise<void> = Promise.resolve()
  let workspaceTransitionCount = 0
  type CachedWorkspace = {
    problem: Problem; code: string; language: Language; path: string; dirty: boolean;
    status: typeof draftSaveStatus.value; statement: string; tests: LocalTestCase[];
    activeTest: string; input: string; result: RunResult | null; debug: DebugResult | null; breakpoints: number[];
    summary: typeof allTestRunSummary.value;
    testsReady: boolean;
  }
  const workspaceBuffers = new Map<string, CachedWorkspace>()
  const workspaceSaves = new Map<string, Promise<void>>()
  const normalizeWorkspacePath = (path: string) => path.replace(/\\/g, '/').toLowerCase()
  function workspaceBufferKey(platform: Platform, id: string, language: Language, path = '') {
    return path ? `file:${normalizeWorkspacePath(path)}:${language}` : `problem:${platform}:${id.toUpperCase()}:${language}`
  }
  // A draft can gain a disk path without becoming a different editor document.
  const editorKeysByPath = new Map<string, string>()
  const editorDocumentKey = computed(() => {
    const problem = currentProblem.value
    if (!problem) return ''
    const path = draftPath.value
    return editorKeysByPath.get(normalizeWorkspacePath(path))
      ?? workspaceBufferKey(problem.platform, problem.id, currentLanguage.value, path)
  })
  function captureWorkspace() {
    if (!currentProblem.value) return
    const state: CachedWorkspace = {
      problem: currentProblem.value, code: currentCode.value, language: currentLanguage.value,
      path: draftPath.value, dirty: draftDirty.value, status: draftSaveStatus.value,
      statement: localStatement.value, tests: testCases.value, activeTest: activeTestCaseId.value,
      input: runInput.value, result: runResult.value, debug: debugResult.value, breakpoints: breakpoints.value,
      summary: allTestRunSummary.value,
      testsReady,
    }
    workspaceBuffers.set(workspaceBufferKey(state.problem.platform, state.problem.id, state.language, state.path), state)
    workspaceBuffers.set(workspaceBufferKey(state.problem.platform, state.problem.id, state.language), state)
    return state
  }
  function tryActivateCachedWorkspace(context: { platform: Platform; problemId: string; language: Language; path?: string }) {
    if (workspaceTransitionCount || debugSession.value?.sessionId || isRunning.value || isDebugging.value) return false
    if (currentProblem.value?.platform === context.platform && currentProblem.value.id === context.problemId
      && currentLanguage.value === context.language && (!context.path || normalizeWorkspacePath(draftPath.value) === normalizeWorkspacePath(context.path))) return true
    const state = workspaceBuffers.get(workspaceBufferKey(context.platform, context.problemId, context.language, context.path))
    if (!state) return false
    if (saveTimer) clearTimeout(saveTimer)
    captureWorkspace()
    // persistDraft captures the source identity before its first await.
    void persistDraft(true).catch(e => { error.value = String(e) })
    currentProblem.value = state.problem
    prepareWorkspaceDetails(state.testsReady)
    currentCode.value = state.code
    currentLanguage.value = state.language
    draftPath.value = state.path
    draftDirty.value = state.dirty
    draftSaveStatus.value = state.status
    localStatement.value = state.statement
    testCases.value = state.tests
    activeTestCaseId.value = state.activeTest
    runInput.value = state.input
    runResult.value = state.result
    debugResult.value = state.debug
    breakpoints.value = state.breakpoints
    allTestRunSummary.value = state.summary
    scheduleWorkspaceDetails(state.problem)
    // Check clean buffers against disk after painting, without delaying navigation.
    if (state.path && !state.dirty) {
      const expected = state.code
      const path = state.path
      const key = workspaceBufferKey(state.problem.platform, state.problem.id, state.language, path)
      afterPaint(() => {
        const before = workspaceBuffers.get(key)
        if (!before || before.dirty || before.path !== path || before.code !== expected) return
        void invoke<string>('read_workspace_file', { path }).then(code => {
        const latest = workspaceBuffers.get(key)
        if (!latest || latest.path !== path || latest.dirty || latest.code !== expected) return
        const active = normalizeWorkspacePath(draftPath.value) === normalizeWorkspacePath(latest.path) && currentLanguage.value === latest.language
        if (active && (draftDirty.value || currentCode.value !== expected)) return
        latest.code = code
        if (active) currentCode.value = code
        }).catch(e => { error.value = String(e) })
      })
    }
    return true
  }
  let catalogCache = getDataCenterValue<CatalogCache | null>('problem-catalog', null)
  const savedQojArchiveCache = getDataCenterValue<QojArchiveCache | null>('qoj-archive', null)
  let qojArchiveCache: QojArchiveCache = savedQojArchiveCache?.version === 4 ? savedQojArchiveCache : { version: 4, pages: {} }

  const qojCatalogPage = ref<QojProblemPage | null>(null)
  const qojCatalogCache = reactive(getDataCenterValue<Record<string, QojProblemPage>>('qoj-catalog-pages', {}))
  let qojCountRevision = 0
  const qojCountError = ref('')
  const isCountingQoj = ref(false)
  const qojCatalogTotal = computed(() => {
    const pages = qojCatalogPage.value?.totalPages
    if (!pages) return null
    const ids = new Set<string>()
    for (let index = 1; index <= pages; index++) {
      const cached = qojCatalogCache[`${searchQuery.value.trim()}:${index}`]
      if (!cached || !cached.updatedAt || Date.now() - cached.updatedAt > 86400000) return null
      for (const item of cached.problems) ids.add(item.id)
    }
    return ids.size
  })
  const qojCountProgress = computed(() => {
    const pages = qojCatalogPage.value?.totalPages ?? 0
    let completed = 0
    const ids = new Set<string>()
    for (let index = 1; index <= pages; index++) {
      const cached = qojCatalogCache[`${searchQuery.value.trim()}:${index}`]
      if (!cached?.updatedAt || Date.now() - cached.updatedAt > 86400000) continue
      completed++
      for (const item of cached.problems) ids.add(item.id)
    }
    return { completed, pages, problems: ids.size }
  })
  async function countQojCatalog() {
    if (isCountingQoj.value || qojCatalogTotal.value !== null || !qojCatalogPage.value) return
    const keyword = searchQuery.value.trim()
    let pages = qojCatalogPage.value.totalPages
    const revision = qojCountRevision
    let nextPage = 1
    let failed = false
    isCountingQoj.value = true
    qojCountError.value = ''
    const cancelled = () => revision !== qojCountRevision || searchQuery.value.trim() !== keyword
    const worker = async () => {
      while (!failed && !cancelled() && nextPage <= pages) {
        const index = nextPage++
        const key = `${keyword}:${index}`
        const cached = qojCatalogCache[key]
        if (cached?.updatedAt && Date.now() - cached.updatedAt <= 86400000) continue
        await new Promise(resolve => window.setTimeout(resolve, 150))
        if (cancelled()) return
        try {
          let result: QojProblemPage | undefined
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              result = await withOjDiagnostic('qoj', 'fetch-catalog', () => invoke<QojProblemPage>('fetch_problems_qoj', { page: index, keyword }))
              break
            } catch (cause) {
              if (attempt === 2 || cancelled()) throw cause
              await new Promise(resolve => window.setTimeout(resolve, 1000 * (attempt + 1)))
            }
          }
          if (cancelled() || !result) return
          pages = result.totalPages
          if (qojCatalogPage.value && searchQuery.value.trim() === keyword) qojCatalogPage.value.totalPages = pages
          if (result.page !== index) {
            if (index > pages) continue
            throw new Error('QOJ 题库分页发生变化，请更新题库后重试')
          }
          qojCatalogCache[key] = { ...result, updatedAt: Date.now() }
          if (index % 10 === 0) await saveDataCenterValue('qoj-catalog-pages', qojCatalogCache)
        } catch (cause) {
          failed = true
          throw cause
        }
      }
    }
    try {
      // Three bounded workers keep counting when the catalog panel is hidden.
      // They fill only the cache and never replace the visible page or its rows.
      const results = await Promise.allSettled(Array.from({ length: 3 }, worker))
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') qojCountError.value = String(failure.reason)
    } finally {
      try { await saveDataCenterValue('qoj-catalog-pages', qojCatalogCache) }
      catch (cause) { qojCountError.value = String(cause) }
      isCountingQoj.value = false
      if (currentPlatform.value === 'qoj' && (searchQuery.value.trim() !== keyword || revision !== qojCountRevision)) void countQojCatalog()
    }
  }
  let qojCatalogRequestId = 0
  async function fetchQojProblems(targetPage = 1, force = false) {
    const request = ++qojCatalogRequestId
    const keyword = searchQuery.value.trim()
    const key = `${keyword}:${targetPage}`
    if (force) {
      qojCountRevision++
      for (const cachedKey of Object.keys(qojCatalogCache)) {
        if (cachedKey.slice(0, cachedKey.lastIndexOf(':')) === keyword) delete qojCatalogCache[cachedKey]
      }
    }
    isLoadingCatalog.value = true
    error.value = null
    // Do not show rows belonging to the previous query or page while reading.
    qojCatalogPage.value = qojCatalogCache[key] ?? null
    try {
      const result = !force && qojCatalogCache[key] ? qojCatalogCache[key]
        : await withOjDiagnostic('qoj', 'fetch-catalog', () => invoke<QojProblemPage>('fetch_problems_qoj', { page: targetPage, keyword, force }))
      result.updatedAt ??= Date.now()
      qojCatalogCache[key] = result
      void saveDataCenterValue('qoj-catalog-pages', qojCatalogCache)
      if (request !== qojCatalogRequestId || currentPlatform.value !== 'qoj') return
      qojCatalogPage.value = result
      page.value = result.page
      const merged = new Map(problems.value.map(p => [`${p.platform}:${p.id}`, p]))
      for (const item of result.problems) {
        const previous = merged.get(`qoj:${item.id}`)
        merged.set(`qoj:${item.id}`, previous?.description ? previous : item)
      }
      problems.value = [...merged.values()]
    } catch (cause) {
      if (request === qojCatalogRequestId && currentPlatform.value === 'qoj') error.value = String(cause)
    } finally {
      if (request === qojCatalogRequestId && currentPlatform.value === 'qoj') isLoadingCatalog.value = false
    }
  }

  function qojArchiveKey(url = 'https://qoj.ac/category') {
    return url.replace(/\/$/, '').replace(/^http:/i, 'https:')
  }

  function qojArchiveProblems(entries: QojArchiveEntry[]): { entry: QojArchiveEntry; problem: QojArchiveProblem }[] {
    return entries.flatMap((entry) => [
      ...entry.problems.map((problem) => ({ entry, problem })),
      ...qojArchiveProblems(entry.children ?? []),
    ])
  }

  async function fetchQojArchive(url = 'https://qoj.ac/category', force = false, rememberCurrent = false) {
    const key = qojArchiveKey(url)
    if (!force && qojArchiveCache.pages[key]) {
      if (rememberCurrent && qojArchivePage.value) qojArchiveHistory.value.push(qojArchivePage.value)
      qojArchivePage.value = qojArchiveCache.pages[key]
      qojSelectedContest.value = null
      return
    }
    isLoadingQojArchive.value = true
    error.value = null
    try {
      const page = await withOjDiagnostic('qoj', 'fetch-archive', () => invoke<QojArchivePage>('fetch_qoj_archive', { url: key }))
      qojArchiveCache = { version: 4, pages: { ...qojArchiveCache.pages, [qojArchiveKey(page.url)]: page } }
      await saveDataCenterValue('qoj-archive', qojArchiveCache)
      const discovered = qojArchiveProblems(page.entries).map(({ entry, problem }) => ({
        id: problem.id,
        title: problem.title || problem.label || `QOJ ${problem.id}`,
        tags: [],
        platform: 'qoj' as Platform,
        source: `QOJ · ${entry.title}`,
        url: problem.url,
      }))
      const merged = new Map(problems.value.map((problem) => [`${problem.platform}:${problem.id}`, problem]))
      for (const problem of discovered) if (!merged.has(`qoj:${problem.id}`)) merged.set(`qoj:${problem.id}`, problem)
      problems.value = [...merged.values()]
      if (rememberCurrent && qojArchivePage.value) qojArchiveHistory.value.push(qojArchivePage.value)
      qojArchivePage.value = page
      qojSelectedContest.value = null
    } catch (cause) {
      error.value = typeof cause === 'string' ? cause : (cause as Error)?.message ?? '读取 QOJ 比赛归档失败'
      throw cause
    } finally { isLoadingQojArchive.value = false }
  }

  async function openQojArchiveEntry(entry: QojArchiveEntry, force = false) {
    if (isLoadingQojArchive.value) return
    if (entry.kind === 'group') {
      if (qojArchivePage.value) qojArchiveHistory.value.push(qojArchivePage.value)
      qojArchivePage.value = {
        title: entry.title,
        url: entry.url,
        entries: entry.children ?? [],
      }
      qojSelectedContest.value = null
      return
    }
    if (entry.kind === 'contest') {
      isLoadingQojArchive.value = true
      error.value = null
      try {
        const page = (!force && qojArchiveCache.pages[`contest:${entry.url}`]) || await withOjDiagnostic('qoj', 'fetch-contest', () => invoke<QojArchivePage>('fetch_qoj_archive', { url: entry.url }))
        const resolved = page.entries.find((candidate) => candidate.kind === 'contest')
        if (!resolved?.problems.length) throw new Error('QOJ 比赛中没有可读取的公开题目')
        qojSelectedContest.value = { ...entry, ...resolved }
        qojArchiveCache = { version: 4, pages: { ...qojArchiveCache.pages, [`contest:${entry.url}`]: page } }
        await saveDataCenterValue('qoj-archive', qojArchiveCache)
        const merged = new Map(problems.value.map((problem) => [`${problem.platform}:${problem.id}`, problem]))
        for (const problem of resolved.problems) {
          const discovered: Problem = { id: problem.id, title: problem.title || problem.label, tags: [], platform: 'qoj', source: `QOJ · ${resolved.title}`, url: problem.url }
          if (!merged.has(`qoj:${problem.id}`)) merged.set(`qoj:${problem.id}`, discovered)
        }
        problems.value = [...merged.values()]
      } catch (cause) {
        error.value = typeof cause === 'string' ? cause : (cause as Error)?.message ?? '读取 QOJ 比赛题目失败'
        throw cause
      } finally { isLoadingQojArchive.value = false }
      return
    }
    await fetchQojArchive(entry.url, false, true)
  }

  function backQojArchive() {
    if (qojSelectedContest.value) {
      qojSelectedContest.value = null
      return
    }
    const previous = qojArchiveHistory.value.pop()
    if (previous) qojArchivePage.value = previous
  }

  async function readQojContest(url: string): Promise<QojArchivePage> {
    return qojArchiveCache.pages[`contest:${url}`] || await withOjDiagnostic('qoj', 'fetch-contest', () => invoke<QojArchivePage>('fetch_qoj_archive', { url }))
  }

  async function openQojArchiveProblem(problem: QojArchiveProblem) {
    await openRecommendedProblem({ platform: 'qoj', id: problem.id, title: problem.title || problem.label, url: problem.url })
  }

  function saveCatalogCache() {
    catalogCache = {
      version: 1,
      updatedAt: Date.now(),
      cf: problems.value.filter((problem) => problem.platform === 'codeforces'),
      luogu: problems.value.filter((problem) => problem.platform === 'luogu'),
      atcoder: problems.value.filter((problem) => problem.platform === 'atcoder'),
      luoguTotal: luoguTotal.value,
      luoguPerPage: luoguPerPage.value,
      luoguTags: luoguTags.value,
    }
    void saveDataCenterValue('problem-catalog', catalogCache)
  }

  function newTestCase(input = '', expectedOutput = ''): LocalTestCase {
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      input,
      expectedOutput,
      actualOutput: '',
      stderr: '',
      status: 'idle',
    }
  }

  function testStorageKey(problem = currentProblem.value) {
    return problem ? `${problem.platform}:${problem.id}` : ''
  }

  function readStoredTestCases(): Record<string, LocalTestCase[]> {
    return getDataCenterValue<Record<string, LocalTestCase[]>>('local-test-cases', {})
  }

  function persistTestCases() {
    const key = testStorageKey()
    if (!key) return
    const saved = readStoredTestCases()
    saved[key] = testCases.value
    void saveDataCenterValue('local-test-cases', saved)
  }

  function loadTestCases(problem: Problem, preferFreshSamples = false) {
    const saved = readStoredTestCases()[testStorageKey(problem)]
    const source = !preferFreshSamples && Array.isArray(saved)
      ? saved
      : (problem.samples?.length
          ? problem.samples.map((sample) => newTestCase(sample.input, sample.output))
          : [newTestCase()])
    testCases.value = source.map((test) => ({
      ...newTestCase(),
      ...test,
      id: test.id || newTestCase().id,
      status: test.status === 'running' ? 'idle' : test.status,
    }))
    activeTestCaseId.value = testCases.value[0]?.id ?? ''
    runInput.value = testCases.value[0]?.input ?? ''
    allTestRunSummary.value = null
    testsReady = true
  }

  // Keep code navigation separate from test restoration and remote statements.
  function prepareWorkspaceDetails(ready = false) {
    cancelSecondary?.()
    secondarySequence++
    testsReady = ready
    isLoadingTests.value = true
    isPreparingStatement.value = true
  }

  function failWorkspaceDetails(cause: unknown): never {
    cancelSecondary?.()
    secondarySequence++
    isLoadingTests.value = false
    isPreparingStatement.value = false
    error.value = String(cause)
    throw cause
  }

  function scheduleWorkspaceDetails(problem: Problem) {
    const sequence = secondarySequence
    const path = draftPath.value
    const language = currentLanguage.value
    const stillCurrent = () => sequence === secondarySequence && isCurrentProblem(problem)
      && draftPath.value === path && currentLanguage.value === language
    cancelSecondary = afterPaint(() => {
      if (!stillCurrent()) return
      if (!testsReady) loadTestCases(problem)
      isLoadingTests.value = false
      isPreparingStatement.value = false
      captureWorkspace()
      const hadSamples = Boolean(problem.samples?.length)
      const hasSavedTests = Object.prototype.hasOwnProperty.call(readStoredTestCases(), testStorageKey(problem))
      const activeProblem = currentProblem.value!
      void fetchProblemDetail(activeProblem).then(() => {
        if (!stillCurrent() || hadSamples || hasSavedTests || !activeProblem.samples?.length) return
        const untouched = testCases.value.length === 1 && !testCases.value[0].input
          && !testCases.value[0].expectedOutput && testCases.value[0].status === 'idle'
        if (untouched) { loadTestCases(activeProblem, true); captureWorkspace() }
      })
    })
  }

  function addTestCase(input = '', expectedOutput = '') {
    const test = newTestCase(input, expectedOutput)
    testCases.value.push(test)
    activeTestCaseId.value = test.id
    runInput.value = input
    allTestRunSummary.value = null
    persistTestCases()
    return test.id
  }

  function removeTestCase(id: string) {
    const index = testCases.value.findIndex((test) => test.id === id)
    if (index < 0) return
    testCases.value.splice(index, 1)
    if (!testCases.value.length) testCases.value.push(newTestCase())
    if (activeTestCaseId.value === id) {
      const next = testCases.value[Math.min(index, testCases.value.length - 1)]
      activeTestCaseId.value = next.id
      runInput.value = next.input
    }
    allTestRunSummary.value = null
    persistTestCases()
  }

  function clearTestCases() {
    testCases.value = []
    activeTestCaseId.value = ''
    runInput.value = ''
    allTestRunSummary.value = null
    persistTestCases()
  }

  function selectTestCase(id: string) {
    const test = testCases.value.find((candidate) => candidate.id === id)
    if (!test) return
    activeTestCaseId.value = id
    runInput.value = test.input
  }

  function updateTestCase(id = activeTestCaseId.value) {
    const active = testCases.value.find((test) => test.id === id)
    if (active) {
      active.status = 'idle'
      activeTestCaseId.value = active.id
      runInput.value = active.input
    }
    allTestRunSummary.value = null
    persistTestCases()
  }

  function toggleProblemTags() {
    showProblemTags.value = !showProblemTags.value
    void saveDataCenterValue('show-problem-tags', showProblemTags.value)
  }

  function queueWorkspaceTransition<T>(operation: () => Promise<T>) {
    workspaceTransitionCount++
    const next = workspaceTransition.then(operation, operation).finally(() => { workspaceTransitionCount-- })
    workspaceTransition = next.then(() => undefined, () => undefined)
    return next
  }

  function problemKey(problem: Problem) {
    return `${problem.platform}:${problem.id.toUpperCase()}`
  }

  function changeDetailLoadCount(problem: Problem, delta: 1 | -1) {
    const key = problemKey(problem)
    const next = Math.max(0, (detailLoadCounts.value[key] ?? 0) + delta)
    if (next) detailLoadCounts.value = { ...detailLoadCounts.value, [key]: next }
    else {
      const { [key]: _finished, ...rest } = detailLoadCounts.value
      detailLoadCounts.value = rest
    }
  }

  function isCurrentProblem(problem: Problem) {
    return Boolean(currentProblem.value && problemKey(currentProblem.value) === problemKey(problem))
  }

  let luoguRecordQueue: Promise<unknown> = Promise.resolve()

  async function recoverLuoguSubmission(submission: Submission) {
    let lastError = ''
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fetchLuoguRecordDetail(submission)
        if (!isLuoguJudging(submission.status)) return
      } catch (reason) { lastError = String(reason) }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1500))
    }
    submission.status = 'Interrupted'
    submission.message = `尚未确认最终结果，点击记录可重新查询洛谷 R${submission.remoteId}${lastError ? `：${lastError}` : ''}`
    lastSubmitError.value = submission.message
  }

  // ── 筛选 & 翻页 ──
  const searchQuery = ref('') // 题号/标题 关键词
  const minRating = ref<number | null>(null)
  const maxRating = ref<number | null>(null)
  const selectedTags = ref<Set<string>>(new Set())
  const page = ref(1)
  const pageSize = 50
  const luoguTotal = ref(0)
  const luoguPerPage = ref(50)
  const luoguTags = ref<LuoguTag[]>([])
  const luoguType = ref('')
  const luoguDifficulty = ref<number | null>(null)
  const isLoadingCatalog = ref(false)
  const isRefreshingCfCatalog = ref(false)
  const isRefreshingAtCoderCatalog = ref(false)
  // 洛谷筛选会在快速点击标签/翻页时并发请求。只允许最后一次响应更新界面，
  // 避免较慢的旧请求覆盖用户刚选择的新条件。
  let luoguCatalogRequestId = 0

  // 所有可用标签（按出现频率排序）
  const allTags = computed(() => {
    if (currentPlatform.value === 'luogu' && luoguTags.value.length) {
      return luoguTags.value
        .filter((tag) => tag.tagType === 2)
        .map((tag) => tag.name)
    }
    const freq: Record<string, number> = {}
    for (const p of problems.value) {
      if (p.platform !== currentPlatform.value) continue
      for (const t of p.tags) {
        freq[t] = (freq[t] || 0) + 1
      }
    }
    return Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([tag]) => tag)
  })

  // 筛选后的全部结果（未分页）
  const filteredProblems = computed(() => {
    if (currentPlatform.value === 'qoj') return qojCatalogPage.value?.problems ?? []
    let list = problems.value.filter((p) => p.platform === currentPlatform.value)

    // 洛谷题库由服务端完成筛选和分页；这里直接展示当前响应页。
    if (currentPlatform.value === 'luogu') return list

    // 题号/标题搜索
    if (searchQuery.value.trim()) {
      const q = searchQuery.value.trim().toLowerCase()
      list = list.filter(
        (p) =>
          p.id.toLowerCase().includes(q) ||
          p.title.toLowerCase().includes(q),
      )
    }

    // 难度范围
    if (minRating.value != null) {
      list = list.filter((p) => (p.rating ?? 0) >= minRating.value!)
    }
    if (maxRating.value != null) {
      list = list.filter((p) => (p.rating ?? 9999) <= maxRating.value!)
    }

    // 标签筛选（选中任一标签即匹配）
    if (selectedTags.value.size > 0) {
      list = list.filter((p) =>
        p.tags.some((t) => selectedTags.value.has(t)),
      )
    }

    if (currentPlatform.value === 'codeforces') list = [...list].sort(compareCodeforcesProblems)

    return list
  })

  // 分页后的结果
  const pagedProblems = computed(() => {
    if (currentPlatform.value === 'luogu' || currentPlatform.value === 'qoj') return filteredProblems.value
    const start = (page.value - 1) * pageSize
    return filteredProblems.value.slice(start, start + pageSize)
  })

  const totalPages = computed(() => currentPlatform.value === 'luogu'
    ? Math.max(1, Math.ceil(luoguTotal.value / luoguPerPage.value))
    : currentPlatform.value === 'qoj' ? qojCatalogPage.value?.totalPages ?? 1
    : Math.max(1, Math.ceil(filteredProblems.value.length / pageSize)),
  )

  const currentSubmissions = computed(() =>
    currentProblem.value
      ? submissions.value.filter((s) => s.problemId === currentProblem.value!.id && (!s.platform || s.platform === currentProblem.value!.platform))
      : []
  )

  async function persistSubmissions() {
    await invoke('save_submissions', { submissions: submissions.value })
  }

  function submittedVersionName(timestamp: number, status: Verdict) {
    const date = new Date(timestamp)
    const part = (value: number) => String(value).padStart(2, '0')
    const time = `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`
    return `${time} · ${status}`
  }

  async function saveSubmittedCodeVersion(platform: Platform, problemId: string, language: Language, code: string, timestamp: number, status: Verdict) {
    await invoke('create_code_snapshot', {
      platform,
      problemId,
      language,
      code,
      name: submittedVersionName(timestamp, status),
    })
  }

  // ── 筛选/翻页操作 ──
  async function toggleTag(tag: string) {
    const next = new Set(selectedTags.value)
    if (next.has(tag)) next.delete(tag)
    else next.add(tag)
    selectedTags.value = next
    page.value = 1 // 切换标签时回到第一页
    if (currentPlatform.value === 'luogu') await fetchLuoguProblems()
  }

  function clearFilters() {
    searchQuery.value = ''
    minRating.value = null
    maxRating.value = null
    selectedTags.value = new Set()
    luoguType.value = ''
    luoguDifficulty.value = null
    page.value = 1
  }

  async function setPage(p: number) {
    page.value = Math.max(1, Math.min(p, totalPages.value))
    if (currentPlatform.value === 'luogu') await fetchLuoguProblems(page.value)
    if (currentPlatform.value === 'qoj') await fetchQojProblems(page.value)
  }

  async function applyProblemFilters() {
    page.value = 1
    if (currentPlatform.value === 'luogu') await fetchLuoguProblems(1)
    if (currentPlatform.value === 'qoj') await fetchQojProblems(1)
  }

  async function resetProblemFilters() {
    clearFilters()
    if (currentPlatform.value === 'luogu') await fetchLuoguProblems(1)
    if (currentPlatform.value === 'qoj') await fetchQojProblems(1)
  }

  // ── 认证操作 ──

  /** 通过内嵌浏览器登录 Codeforces */
  async function loginViaBrowser() {
    isCfLoginOpening.value = true
    error.value = null
    try {
      const result = await invoke<{ success: boolean; message: string }>('login_via_browser', {
        switchAccount: isLoggedIn.value,
        currentUsername: cfAccount.value || null,
      })
      if (result.success) {
        error.value = null
        // 不立即设置 isLoggedIn — 等待 on_cf_login 的事件回调
      } else {
        error.value = result.message
      }
    } catch (e: any) {
      error.value = typeof e === 'string' ? e : e?.message ?? '打开浏览器登录失败'
    } finally {
      isCfLoginOpening.value = false
    }
  }

  /** 监听来自 Rust 的登录事件 */
  function setupEventListener() {
    listen<string | boolean>('cf-login-success', async (event) => {
      isLoggedIn.value = true
      if (typeof event.payload === 'string') cfAccount.value = event.payload.trim()
      isCfLoginOpening.value = false
      error.value = null
      await Promise.allSettled([refreshAccounts(), fetchProblems(true)])
    })
    listen<string>('cf-login-error', async (event) => {
      isCfLoginOpening.value = false
      error.value = event.payload
    })
    listen<string>('luogu-login-success', (event) => {
      luoguLoggedIn.value = true
      luoguAccount.value = event.payload?.trim() || luoguAccount.value
      isLuoguLoginOpening.value = false
      error.value = null
    })
    listen<string>('luogu-login-error', (event) => { isLuoguLoginOpening.value = false; error.value = event.payload })
    listen<{ loggedIn: boolean; username?: string }>('qoj-login-success', event => {
      // Invalidate checks started before the login navigation completed.
      qojAccountCheckSequence++
      qojLoggedIn.value = event.payload.loggedIn
      qojAccount.value = event.payload.username?.trim() || qojAccount.value
      isQojLoginOpening.value = false
      error.value = null
    })
    listen('qoj-login-closed', () => { isQojLoginOpening.value = false })
  }

  async function loginLuogu() {
    isLuoguLoginOpening.value = true
    error.value = null
    try {
      await invoke('login_luogu_browser', {
        switchAccount: luoguLoggedIn.value,
        currentUsername: luoguAccount.value || null,
      })
    }
    catch (e) { error.value = String(e) }
    finally { isLuoguLoginOpening.value = false }
  }

  function applyLuoguAccountStatus(result: { loggedIn: boolean; username?: string }) {
    const username = result.username?.trim() ?? ''
    luoguLoggedIn.value = result.loggedIn
    luoguAccount.value = result.loggedIn ? (username || luoguAccount.value) : ''
  }

  async function inspectQojAccount() {
    const sequence = ++qojAccountCheckSequence
    const account = await withOjDiagnostic('qoj', 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>('inspect_external_account', { platform: 'qoj' }))
    if (sequence === qojAccountCheckSequence) {
      qojLoggedIn.value = account.loggedIn
      qojAccount.value = account.loggedIn ? (account.username?.trim() || qojAccount.value) : ''
      if (account.loggedIn) isQojLoginOpening.value = false
    }
    return account
  }

  async function ensureOjAccount(platform: 'codeforces' | 'luogu' | 'qoj') {
    try {
      const result = platform === 'qoj' ? await inspectQojAccount()
        : await withOjDiagnostic(platform, 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>(platform === 'luogu' ? 'inspect_luogu_account' : 'inspect_cf_account'))
      if (platform === 'luogu') {
        applyLuoguAccountStatus(result)
      } else if (platform !== 'qoj') {
        isLoggedIn.value = result.loggedIn
        cfAccount.value = result.loggedIn ? (result.username?.trim() || cfAccount.value) : ''
      }
      const loggedIn = platform === 'luogu' ? luoguLoggedIn.value : platform === 'qoj' ? qojLoggedIn.value : isLoggedIn.value
      if (!loggedIn) lastSubmitError.value = `尚未登录${platform === 'luogu' ? '洛谷' : platform === 'qoj' ? ' QOJ' : ' Codeforces'}，请先到顶部“设置 → OJ 账号”登录`
      return loggedIn
    } catch (reason) {
      lastSubmitError.value = `无法确认登录状态：${String(reason)}`
      return false
    }
  }

  async function submitLuogu() {
    if (isSubmitting.value || !currentProblem.value || currentProblem.value.platform !== 'luogu' || !currentCode.value.trim()) return
    isSubmitting.value = true
    lastSubmitError.value = null
    const retryingCaptcha = Boolean(
      luoguPendingPayload
      && luoguCaptchaImage.value
      && currentProblem.value.id === luoguPendingPayload.problemId,
    )
    const settings = useSettingsStore()
    const payload = retryingCaptcha ? luoguPendingPayload! : {
      problemId: currentProblem.value.id,
      code: currentCode.value,
      language: currentLanguage.value,
      tags: [...currentProblem.value.tags],
      languageId: currentLanguage.value === 'cpp'
        ? settings.luoguCppLanguageId
        : currentLanguage.value === 'python'
          ? settings.luoguPythonLanguageId
          : 33,
      enableO2: currentLanguage.value === 'cpp' && settings.luoguEnableO2,
    }
    let sub = submissions.value.find((item) => item.platform === 'luogu' && item.problemId === payload.problemId && item.status === 'Pending')
    if (!sub) {
      sub = { id: `SUB-${Date.now()}`, problemId: payload.problemId, platform: 'luogu', status: 'Pending', language: payload.language, timestamp: Date.now() }
      submissions.value.unshift(sub)
      // Mutate the array's reactive proxy, not the raw object passed to unshift.
      // Otherwise result updates can bypass watchers and leave Queue on screen.
      sub = submissions.value[0]
    }
    isSubmitting.value = true
    lastSubmitError.value = null
    await persistSubmissions().catch(() => undefined)
    try {
      if (!retryingCaptcha) await persistDraft()
      const raw = await withOjDiagnostic('luogu', 'submit', () => invoke<string>('submit_luogu', {
        problemId: payload.problemId,
        language: payload.language,
        languageId: payload.languageId,
        enableO2: payload.enableO2,
        code: payload.code,
        captcha: luoguCaptcha.value.trim() || null,
      }))
      const result = JSON.parse(raw)
      if (result.captchaRequired) {
        luoguPendingPayload = payload
        luoguCaptchaImage.value = result.captchaImage
        luoguCaptchaProblemId.value = payload.problemId
        luoguCaptcha.value = ''
        lastSubmitError.value = '请输入图形验证码后再次提交'
        sub.message = '等待输入图形验证码'
        isSubmitting.value = false
        return
      }
      sub.remoteId = Number(result.rid) || undefined
      if (result.error && !sub.remoteId) throw new Error(result.error)
      // A successful submission is stronger evidence than the optional account
      // preflight, whose home-page selectors may lag behind Luogu UI changes.
      luoguLoggedIn.value = true
      sub.status = result.pending || result.error ? 'Running' : (luoguVerdicts[result.status] ?? 'Failed')
      sub.message = undefined
      sub.timeMs = typeof result.time === 'number' ? result.time : undefined
      sub.memoryBytes = typeof result.memory === 'number' ? result.memory : undefined
      sub.score = typeof result.score === 'number' ? result.score : undefined
      if (isLuoguJudging(sub.status)) {
        if (sub.remoteId) {
          sub.message = '正在重新查询洛谷评测结果…'
          await persistSubmissions().catch(() => undefined)
          await recoverLuoguSubmission(sub)
        } else {
          sub.status = 'Interrupted'
          sub.message = '未取得评测记录号，请到洛谷确认提交结果'
          lastSubmitError.value = sub.message
        }
      }
      luoguCaptchaImage.value = ''
      luoguCaptcha.value = ''
      luoguCaptchaProblemId.value = ''
      luoguPendingPayload = null
      if (sub.status === 'Accepted') await useLearningStore().recordAccepted(`luogu:${payload.problemId}`, payload.tags)
      await saveSubmittedCodeVersion('luogu', payload.problemId, payload.language, payload.code, sub.timestamp, sub.status)
        .catch((cause) => { error.value = `提交成功，但自动保存代码版本失败：${String(cause)}` })
    } catch (e) {
      luoguCaptchaImage.value = ''
      luoguCaptcha.value = ''
      luoguCaptchaProblemId.value = ''
      luoguPendingPayload = null
      sub.status = 'Failed'; sub.message = String(e); isSubmitting.value = false; lastSubmitError.value = String(e)
    } finally {
      isSubmitting.value = false
      await persistSubmissions().catch(() => undefined)
    }
  }

  async function cancelLuoguCaptcha() {
    const problemId = luoguCaptchaProblemId.value
    luoguCaptchaImage.value = ''
    luoguCaptcha.value = ''
    luoguCaptchaProblemId.value = ''
    luoguPendingPayload = null
    const pending = submissions.value.find((item) => item.platform === 'luogu' && item.problemId === problemId && item.status === 'Pending')
    if (pending) { pending.status = 'Interrupted'; pending.message = '用户取消了验证码提交' }
    lastSubmitError.value = problemId ? `已取消 ${problemId} 的验证码提交` : null
    await persistSubmissions().catch(() => undefined)
  }

  /** 尝试从本地持久化恢复会话 */
  async function checkSession() {
    try {
      const result = await invoke<{ success: boolean; message: string }>('restore_session')
      if (result.success) {
        isLoggedIn.value = true
      }
    } catch (e: any) {
      console.log('未恢复会话:', e)
    }
  }

  async function refreshAccounts() {
    isRefreshingAccounts.value = true
    try {
      // Calibrate pending login buttons; QOJ can be inspected in its open window.
      isAtcoderLoginOpening.value = await invoke<boolean>('external_account_session_status', { platform: 'atcoder' }).catch(() => false)
      isQojLoginOpening.value = await invoke<boolean>('qoj_account_window_open').catch(() => false)
      const qojCheck = inspectQojAccount()
      const atcoderCheck = isAtcoderLoginOpening.value
        ? Promise.resolve({ loggedIn: atcoderLoggedIn.value, username: atcoderAccount.value })
        : withOjDiagnostic('atcoder', 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>('inspect_external_account', { platform: 'atcoder' }))
      const [cf, luogu, atcoder] = await Promise.allSettled([
        withOjDiagnostic('codeforces', 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>('inspect_cf_account')),
        withOjDiagnostic('luogu', 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>('inspect_luogu_account')),
        atcoderCheck,
        qojCheck,
      ])
      if (cf.status === 'fulfilled') {
        isLoggedIn.value = cf.value.loggedIn
        cfAccount.value = cf.value.loggedIn ? (cf.value.username?.trim() || cfAccount.value) : ''
      }
      if (luogu.status === 'fulfilled') {
        applyLuoguAccountStatus(luogu.value)
      }
      if (atcoder.status === 'fulfilled') {
        atcoderLoggedIn.value = atcoder.value.loggedIn
        atcoderAccount.value = atcoder.value.username ?? ''
      }
    } finally {
      isRefreshingAccounts.value = false
    }
  }

  async function loginExternalAccount(platform: 'atcoder' | 'qoj') {
    const opening = platform === 'qoj' ? isQojLoginOpening : isAtcoderLoginOpening
    if (opening.value) return
    opening.value = true
    error.value = null
    try {
      await invoke('open_external_account', { platform, switchAccount: platform === 'qoj' ? qojLoggedIn.value : atcoderLoggedIn.value })
      // QOJ's native monitor follows login redirects and emits success/close events.
      if (platform === 'qoj') return
      const watch = async () => {
        const running = await invoke<boolean>('external_account_session_status', { platform }).catch(() => false)
        opening.value = running
        if (!running) {
          const account = await withOjDiagnostic(platform, 'inspect-account', () => invoke<{ loggedIn: boolean; username?: string }>('inspect_external_account', { platform })).catch(() => null)
          if (account) {
            atcoderLoggedIn.value = account.loggedIn
            atcoderAccount.value = account.username ?? ''
          }
        }
        if (running) window.setTimeout(watch, 700)
      }
      window.setTimeout(watch, 300)
    } catch (cause) {
      error.value = String(cause)
      opening.value = false
    }
  }

  async function openRecommendedProblem(reference: {
    platform: 'codeforces' | 'luogu' | 'atcoder' | 'qoj'
    id: string
    title: string
    url: string
    rating?: number
    difficulty?: Problem['difficulty']
    tags?: string[]
  }) {
    error.value = null
    const cached = [...importedProblems.value, ...problems.value]
      .filter((item) => item.platform === reference.platform && item.id.toUpperCase() === reference.id.toUpperCase())
    let problem = cached.find(item => item.description) ?? cached[0]
    if (!problem) {
      // A set already has enough metadata to open the editor. Fetch after its first paint.
      problem = { ...reference, tags: [...(reference.tags ?? [])] }
      importedProblems.value = [problem, ...importedProblems.value]
      problems.value = [problem, ...problems.value]
    } else {
      const merged = {
        url: problem.url ?? reference.url,
        rating: problem.rating ?? reference.rating,
        difficulty: problem.platform === 'luogu' ? (problem.difficulty ?? reference.difficulty) : undefined,
        tags: problem.tags.length ? problem.tags : [...(reference.tags ?? [])],
      }
      Object.assign(problem, merged)
      for (const cached of [...problems.value, ...importedProblems.value]) {
        if (cached.platform === problem.platform && cached.id.toUpperCase() === problem.id.toUpperCase()) {
          Object.assign(cached, merged)
        }
      }
    }
    activeView.value = 'workspace'
    if (reference.platform === 'qoj' && reference.title && isQojPlaceholderTitle(problem.title, problem.id)) problem.title = reference.title
    await useWorkbenchStore().openProblem(problem)
  }

  /** 应用初始化：恢复会话 + 拉取题目列表（题目 API 公开，无需登录） */
  async function initApp() {
    setupEventListener()
    isLoading.value = true
    error.value = null
    try {
      importedProblems.value = (await invoke<Problem[]>('load_imported_problems').catch(() => []))
        .map((problem) => ({
          ...problem,
          // 旧版本会给所有无 rating 的题目误填 Easy。CF 只使用 rating，
          // 洛谷只保留网站原生的中文难度梯度。
          difficulty: problem.platform === 'luogu' && !['Easy', 'Medium', 'Hard'].includes(String(problem.difficulty))
            ? problem.difficulty
            : undefined,
          // Older saved imports predate rich statement metadata. Luogu has always
          // stored Markdown; legacy AtCoder snapshots were flattened plain text.
          contentFormat: problem.contentFormat
            ?? (problem.platform === 'luogu' ? 'markdown' : problem.platform === 'atcoder' ? 'text' : undefined),
        }))
      problems.value = importedProblems.value
      if (catalogCache?.version === 1) {
        const merged = new Map<string, Problem>()
        for (const problem of [...catalogCache.cf, ...catalogCache.luogu, ...(catalogCache.atcoder ?? []), ...importedProblems.value]) {
          merged.set(`${problem.platform}:${problem.id.toUpperCase()}`, problem)
        }
        problems.value = [...merged.values()]
        luoguTotal.value = catalogCache.luoguTotal
        luoguPerPage.value = catalogCache.luoguPerPage || 50
        luoguTags.value = catalogCache.luoguTags ?? []
      }
      // 三个平台的题目目录都是公开数据。目录预热必须与账号检测完全解耦：
      // 登录窗口、Cookie 检测或某个平台超时，都不能阻塞其他题库加载。
      const accountWarmup = refreshAccounts()
      const catalogWarmup = Promise.allSettled([
        fetchProblems(),
        fetchLuoguProblems(1),
        fetchAtCoderProblems(),
      ])
      submissions.value = await invoke<Submission[]>('load_submissions').catch(() => [])
      let recoveredInterrupted = false
      submissions.value = submissions.value.map((submission) => {
        if (!['Pending', 'Compiling', 'Running'].includes(submission.status)) return submission
        recoveredInterrupted = true
        return {
          ...submission,
          status: 'Interrupted' as Verdict,
          message: '应用上次在等待评测时退出；请到对应 OJ 的提交记录确认最终结果',
        }
      })
      if (recoveredInterrupted) await persistSubmissions().catch(() => undefined)
      ;[toolchains.value] = await Promise.all([
        invoke<ToolchainInfo[]>('detect_toolchains').catch(() => []),
        loadDraftFiles().catch(() => []),
      ])
      // 两个公开题库只获取目录元数据；具体题面仍由 selectProblem
      // 在用户点击题目后按需抓取。
      await Promise.allSettled([checkSession(), accountWarmup, catalogWarmup])
    } finally {
      isLoading.value = false
    }
  }

  /** 获取 Codeforces 题目列表 */
  async function fetchProblems(force = false) {
    isRefreshingCfCatalog.value = true
    error.value = null
    try {
      const fetched = await withOjDiagnostic('codeforces', 'fetch-catalog', () => invoke<Problem[]>('fetch_problems_cf'))
      const importedByKey = new Map(importedProblems.value.map((item) => [`${item.platform}:${item.id}`, item]))
      const enriched = fetched.map((p) => ({
        ...p,
        ...(importedByKey.get(`${p.platform}:${p.id}`) ?? {}),
        rating: p.rating,
        tags: p.tags,
        difficulty: undefined,
        platform: p.platform as Platform,
      }))
      const fetchedKeys = new Set(enriched.map((item) => `${item.platform}:${item.id}`))
      const importedOnly = importedProblems.value
        .filter((item) => item.platform === 'codeforces' && !fetchedKeys.has(`${item.platform}:${item.id}`))
        .map((item) => ({ ...item, difficulty: undefined }))
      const otherPlatforms = problems.value.filter((item) => item.platform !== 'codeforces')
      problems.value = [...enriched, ...importedOnly, ...otherPlatforms]
      saveCatalogCache()
    } catch (e: any) {
      const message = typeof e === 'string' ? e : e?.message ?? '获取题目列表失败'
      // Codeforces 目录来自公开 API，不依赖登录。失败时保留已有缓存，
      // 只有完全没有可展示数据或用户主动刷新时才显示错误。
      if (force || !problems.value.some((problem) => problem.platform === 'codeforces')) error.value = message
    } finally {
      isRefreshingCfCatalog.value = false
    }
  }

  async function refreshCfCatalog() {
    await fetchProblems(true)
  }

  async function fetchAtCoderProblems(force = false) {
    isRefreshingAtCoderCatalog.value = true
    if (force) error.value = null
    try {
      const fetched = await withOjDiagnostic('atcoder', 'fetch-catalog', () => invoke<Problem[]>('fetch_problems_atcoder'))
      const importedByKey = new Map(importedProblems.value.map((item) => [`${item.platform}:${item.id}`, item]))
      const enriched = fetched.map((problem) => ({ ...problem, ...(importedByKey.get(`atcoder:${problem.id}`) ?? {}), rating: problem.rating, platform: 'atcoder' as Platform }))
      const fetchedKeys = new Set(enriched.map((item) => item.id.toUpperCase()))
      const importedOnly = importedProblems.value.filter((item) => item.platform === 'atcoder' && !fetchedKeys.has(item.id.toUpperCase()))
      problems.value = [...problems.value.filter((item) => item.platform !== 'atcoder'), ...enriched, ...importedOnly]
      saveCatalogCache()
    } catch (cause) {
      if (force || !problems.value.some((problem) => problem.platform === 'atcoder')) error.value = String(cause)
    } finally {
      isRefreshingAtCoderCatalog.value = false
    }
  }

  /** 按洛谷当前题库接口进行服务端筛选和分页。 */
  async function fetchLuoguProblems(targetPage = page.value) {
    const requestId = ++luoguCatalogRequestId
    isLoadingCatalog.value = true
    error.value = null
    try {
      const result = await withOjDiagnostic('luogu', 'fetch-catalog', () => invoke<LuoguProblemPage>('fetch_problems_luogu', {
        page: targetPage,
        keyword: searchQuery.value,
        problemType: luoguType.value,
        difficulty: luoguDifficulty.value,
        tagNames: [...selectedTags.value],
      }))
      if (requestId !== luoguCatalogRequestId) return
      luoguTotal.value = result.count
      luoguPerPage.value = result.perPage || 50
      luoguTags.value = result.tags
      const otherPlatforms = problems.value.filter((problem) => problem.platform !== 'luogu')
      problems.value = [...otherPlatforms, ...result.problems]
      page.value = targetPage
      if (targetPage === 1 && !searchQuery.value.trim() && !luoguType.value && !luoguDifficulty.value && selectedTags.value.size === 0) saveCatalogCache()
    } catch (e: any) {
      if (requestId !== luoguCatalogRequestId) return
      error.value = typeof e === 'string' ? e : e?.message ?? '获取洛谷题库失败'
    } finally {
      if (requestId === luoguCatalogRequestId) isLoadingCatalog.value = false
    }
  }

  async function importProblem() {
    if (!importUrl.value.trim()) return
    isImporting.value = true
    error.value = null
    try {
      const problem = await invoke<Problem>('import_problem_url', { url: importUrl.value.trim() })
      if (problem.platform !== 'luogu' || ['Easy', 'Medium', 'Hard'].includes(String(problem.difficulty))) {
        problem.difficulty = undefined
      }
      const key = `${problem.platform}:${problem.id}`
      importedProblems.value = [problem, ...importedProblems.value.filter((item) => `${item.platform}:${item.id}` !== key)]
      await invoke('save_imported_problems', { problems: importedProblems.value })
      problems.value = [problem, ...problems.value.filter((item) => `${item.platform}:${item.id}` !== key)]
      currentPlatform.value = problem.platform
      importUrl.value = ''
      clearFilters()
      await selectProblem(problem)
    } catch (e: any) {
      error.value = typeof e === 'string' ? e : e?.message ?? '导入题目失败'
    } finally {
      isImporting.value = false
    }
  }

  // ── 业务操作 ──

  async function setPlatform(platform: Platform) {
    if (platform !== 'luogu') {
      luoguCatalogRequestId++
      isLoadingCatalog.value = false
    }
    qojCatalogRequestId++
    isLoadingCatalog.value = false
    currentPlatform.value = platform
    page.value = 1
    clearFilters()
    if (platform === 'qoj') { await fetchQojProblems(1); return }
    if (platform === 'luogu') {
      if (!problems.value.some((problem) => problem.platform === 'luogu')) await fetchLuoguProblems(1)
      return
    }
    if (platform === 'atcoder' && !problems.value.some((problem) => problem.platform === 'atcoder')) await fetchAtCoderProblems()
  }

  async function loadCurrentDraft() {
    if (!currentProblem.value) return
    const draft = await invoke<{ path: string; code: string } | null>('load_problem_draft', {
      platform: currentProblem.value.platform,
      problemId: currentProblem.value.id,
      language: currentLanguage.value,
    })
    currentCode.value = draft ? draft.code : useSettingsStore().codeTemplates[currentLanguage.value]
    draftPath.value = draft?.path ?? ''
    draftDirty.value = false
    draftSaveStatus.value = draft ? 'saved' : 'template'
  }

  async function persistDraft(deferUntilPaint = false) {
    if (!currentProblem.value || !draftDirty.value) return
    const problem = currentProblem.value
    const language = currentLanguage.value
    const code = currentCode.value
    const originalPath = draftPath.value
    const state = captureWorkspace()!
    const key = workspaceBufferKey(problem.platform, problem.id, language, originalPath)
    const previous = workspaceSaves.get(key)
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    workspaceSaves.set(key, pending)
    const stillCurrent = () => currentProblem.value === problem && currentLanguage.value === language
      && normalizeWorkspacePath(draftPath.value) === normalizeWorkspacePath(originalPath)
    draftSaveStatus.value = 'saving'
    try {
      if (deferUntilPaint && typeof requestAnimationFrame === 'function') await waitForPaint()
      if (previous) await previous
      let path = originalPath
      if (path) await invoke('save_workspace_file', { path, code })
      else path = await invoke<string>('save_draft', {
        platform: problem.platform, problemId: problem.id, problemTitle: problem.title, language, code,
      })
      if (!originalPath && path) editorKeysByPath.set(normalizeWorkspacePath(path), key)
      const latest = workspaceBuffers.get(workspaceBufferKey(problem.platform, problem.id, language, originalPath)) ?? state
      latest.path = path
      if (latest.code === code) { latest.dirty = false; latest.status = 'saved' }
      workspaceBuffers.set(workspaceBufferKey(problem.platform, problem.id, language, path), latest)
      if (stillCurrent()) {
        draftPath.value = path
        if (currentCode.value === code) { draftDirty.value = false; draftSaveStatus.value = 'saved' }
      }
    } catch (e) {
      state.status = 'error'
      const latest = workspaceBuffers.get(key)
      if (latest) latest.status = 'error'
      if (stillCurrent()) draftSaveStatus.value = 'error'
      throw e
    } finally {
      finish()
      if (workspaceSaves.get(key) === pending) workspaceSaves.delete(key)
    }
  }

  async function loadDraftFiles() {
    draftFiles.value = await invoke<DraftFileInfo[]>('list_drafts')
    return draftFiles.value
  }

  async function openDraftFile(file: DraftFileInfo, buffer?: { text: string; original: string }) {
    if (debugSession.value?.sessionId) await stopDebugSession()
    await queueWorkspaceTransition(async () => {
      if (saveTimer) clearTimeout(saveTimer)
      if (currentProblem.value) void persistDraft(true).catch(e => { error.value = String(e) })
      captureWorkspace()
      prepareWorkspaceDetails()
      const boundProblem = [...problems.value, ...importedProblems.value]
        .find((item) => item.platform === file.platform && item.id === file.problemId)
      const fallbackUrl = file.platform === 'codeforces'
        ? (() => {
            const match = file.problemId.match(/^(\d+)([A-Za-z][A-Za-z0-9]*)$/)
            return match ? `https://codeforces.com/problemset/problem/${match[1]}/${match[2]}` : undefined
          })()
        : file.platform === 'luogu'
          ? `https://www.luogu.com.cn/problem/${file.problemId}`
        : file.platform === 'atcoder'
            ? `https://atcoder.jp/contests/${file.problemId.split('_')[0]}/tasks/${file.problemId}`
            : file.platform === 'qoj'
              ? qojProblemUrl(file.problemId)
            : undefined
      localStatement.value = file.unbound ? (file.statementMarkdown ?? '') : ''
      currentProblem.value = boundProblem ?? {
        id: file.problemId,
        title: file.title || file.problemId.replace(/^\d+_/, '').split('_').join(' '),
        platform: file.platform,
        tags: [],
        contentFormat: 'markdown',
        description: file.unbound
          ? localStatement.value.trim() || '这是一个未绑定题目的本地代码文件。可以正常运行和调试，但不会提交到 OJ。'
          : '正在根据本地记录恢复原题信息。',
        url: fallbackUrl,
      }
      currentLanguage.value = file.language
      const pendingSave = workspaceSaves.get(workspaceBufferKey(file.platform, file.problemId, file.language, file.path))
      if (pendingSave) await pendingSave
      currentCode.value = buffer ? buffer.text : await invoke<string>('read_workspace_file', { path: file.path }).catch(failWorkspaceDetails)
      draftPath.value = file.path
      draftDirty.value = !!buffer && buffer.text !== buffer.original
      runResult.value = null
      debugResult.value = null
      breakpoints.value = []
      draftSaveStatus.value = draftDirty.value ? 'template' : 'saved'
      testCases.value = []
      activeTestCaseId.value = ''
      runInput.value = ''
      allTestRunSummary.value = null
      captureWorkspace()
      scheduleWorkspaceDetails(currentProblem.value)
    })
  }

  async function createEmptyDraft(name: string, language: Language) {
    const file = await invoke<DraftFileInfo>('create_empty_draft', { name, language })
    await loadDraftFiles()
    await openDraftFile(file)
  }

  async function saveLocalStatement(markdown: string, title?: string) {
    if (!currentProblem.value || currentProblem.value.platform !== 'local' || !draftPath.value) {
      throw new Error('只有资源管理器中的未绑定本地代码文件可以编辑题面')
    }
    const nextTitle = title?.trim()
    await invoke('save_local_statement', { path: draftPath.value, statementMarkdown: markdown, title: nextTitle || null })
    localStatement.value = markdown
    if (nextTitle) currentProblem.value.title = nextTitle
    currentProblem.value.description = markdown.trim()
      ? markdown
      : '这是一个未绑定题目的本地代码文件。可以正常运行和调试，但不会提交到 OJ。'
    currentProblem.value.contentFormat = 'markdown'
    const draft = draftFiles.value.find((item) => item.path === draftPath.value)
    if (draft) {
      draft.statementMarkdown = markdown
      if (nextTitle) draft.title = nextTitle
    }
  }

  function workspacePathChanged(oldPath: string, newPath: string) {
    const old = normalizeWorkspacePath(oldPath)
    const next = normalizeWorkspacePath(newPath)
    for (const [path, key] of [...editorKeysByPath]) {
      if (path !== old && !path.startsWith(`${old}/`)) continue
      editorKeysByPath.delete(path)
      editorKeysByPath.set(next + path.slice(old.length), key)
    }
    for (const [key, state] of [...workspaceBuffers]) {
      const path = normalizeWorkspacePath(state.path)
      if (path !== old && !path.startsWith(`${old}/`)) continue
      workspaceBuffers.delete(key)
      if (path === old || path.startsWith(`${old}/`)) state.path = `${newPath}${state.path.slice(oldPath.length)}`
      workspaceBuffers.set(workspaceBufferKey(state.problem.platform, state.problem.id, state.language, state.path), state)
      workspaceBuffers.set(workspaceBufferKey(state.problem.platform, state.problem.id, state.language), state)
    }
    if (!draftPath.value) return
    const oldNormalized = oldPath.replace(/\\/g, '/').toLowerCase()
    const currentNormalized = draftPath.value.replace(/\\/g, '/').toLowerCase()
    if (currentNormalized === oldNormalized) {
      draftPath.value = newPath
      const oldStem = oldPath.split(/[\\/]/).pop()?.replace(/\.(cpp|py|java)$/i, '')
      if (currentProblem.value?.platform === 'local' && currentProblem.value.title === oldStem) {
        currentProblem.value.title = newPath.split(/[\\/]/).pop()?.replace(/\.(cpp|py|java)$/i, '') || currentProblem.value.title
      }
    } else if (currentNormalized.startsWith(`${oldNormalized}/`)) {
      draftPath.value = `${newPath}${draftPath.value.slice(oldPath.length)}`
    }
  }

  async function workspacePathDeleted(path: string) {
    const removed = normalizeWorkspacePath(path)
    for (const key of editorKeysByPath.keys()) {
      if (key === removed || key.startsWith(`${removed}/`)) editorKeysByPath.delete(key)
    }
    for (const [key, state] of workspaceBuffers) {
      const cached = normalizeWorkspacePath(state.path)
      if (cached === removed || cached.startsWith(`${removed}/`)) workspaceBuffers.delete(key)
    }
    if (!draftPath.value) return
    const deleted = path.replace(/\\/g, '/').toLowerCase()
    const current = draftPath.value.replace(/\\/g, '/').toLowerCase()
    if (current !== deleted && !current.startsWith(`${deleted}/`)) return
    if (saveTimer) clearTimeout(saveTimer)
    if (debugSession.value?.sessionId) await stopDebugSession()
    currentProblem.value = null
    localStatement.value = ''
    currentCode.value = ''
    draftPath.value = ''
    draftDirty.value = false
    draftSaveStatus.value = 'template'
    breakpoints.value = []
  }

  async function fetchProblemDetail(problem: Problem, force = false) {
    if (problem.platform === 'local') return
    const isCfMissingRich = problem.platform === 'codeforces'
      && (!(problem.description && problem.contentFormat === 'html') || !!statementError(problem))
    const isLuoguMissingRich = problem.platform === 'luogu'
      && !(problem.description && problem.contentFormat === 'markdown')
    const isAtCoderMissingRich = problem.platform === 'atcoder'
      && !(problem.description && problem.contentFormat === 'html')
    const isQojMissingRich = problem.platform === 'qoj' && (problem.source === 'QOJ' || isQojPlaceholderTitle(problem.title, problem.id) || ((problem.contentFormat !== 'text' || !problem.samples?.length) && /(?:输入|输出)格式\s*#?\d+/.test(problem.description ?? '')) || (!problem.samples?.length && /(?:输入样例|输出样例|样例输入|样例输出)/.test(problem.description ?? '')) || !(problem.description && (problem.contentFormat === 'markdown' || problem.contentFormat === 'html' || (problem.contentFormat === 'text' && problem.note?.startsWith('PDF statement: ')))))
    if (!force && !isCfMissingRich && !isLuoguMissingRich && !isAtCoderMissingRich && !isQojMissingRich) return
    changeDetailLoadCount(problem, 1)
    if (isCurrentProblem(problem)) error.value = null
    try {
      const preserved = { rating: problem.rating, tags: problem.tags, difficulty: problem.difficulty, source: problem.source }
      const detail = problem.platform === 'codeforces'
        ? await withOjDiagnostic('codeforces', 'fetch-statement', () => invoke<Problem>('fetch_problem_detail_cf', { problemId: problem.id }))
        : await withOjDiagnostic(problem.platform, 'fetch-statement', () => invoke<Problem>('import_problem_url', {
            url: problem.url ?? (problem.platform === 'luogu'
              ? `https://www.luogu.com.cn/problem/${problem.id}`
              : problem.platform === 'atcoder'
                ? `https://atcoder.jp/contests/${problem.id.split('_')[0]}/tasks/${problem.id}`
                : problem.platform === 'qoj' ? qojProblemUrl(problem.id) : problem.url ?? ''),
          }))
      const incomplete = statementError(detail, problem)
      if (incomplete) throw new Error(`${incomplete}，未覆盖已有题面，请重试`)
      Object.assign(problem, detail, {
        title: problem.platform === 'qoj' && isQojPlaceholderTitle(detail.title, detail.id) && !isQojPlaceholderTitle(problem.title, problem.id) ? problem.title : detail.title,
        rating: preserved.rating ?? detail.rating,
        tags: preserved.tags.length ? preserved.tags : detail.tags,
        difficulty: preserved.difficulty ?? detail.difficulty,
        source: preserved.source ?? detail.source,
      })
      const importedIndex = importedProblems.value.findIndex(
        (item) => item.platform === problem.platform && item.id === problem.id,
      )
      if (importedIndex >= 0) {
        importedProblems.value[importedIndex] = { ...problem }
      } else {
        importedProblems.value = [{ ...problem }, ...importedProblems.value]
      }
      await invoke('save_imported_problems', { problems: importedProblems.value })
      if (isCurrentProblem(problem)) error.value = null
    } catch (e: any) {
      if (isCurrentProblem(problem)) error.value = typeof e === 'string' ? e : e?.message ?? '题面抓取失败'
      if (force) throw e
    } finally {
      changeDetailLoadCount(problem, -1)
    }
  }

  /**
   * 忽略当前题面的完整度判断，重新从 OJ 获取内容。
   * 只有请求成功后才会覆盖当前对象，因此失败时旧题面仍可继续查看。
   */
  async function refreshCurrentProblem() {
    if (!currentProblem.value || isLoadingDetail.value) return
    const key = testStorageKey(currentProblem.value)
    const hasSavedTests = Object.prototype.hasOwnProperty.call(readStoredTestCases(), key)
    await fetchProblemDetail(currentProblem.value, true)
    if (!hasSavedTests) loadTestCases(currentProblem.value, true)
  }

  async function selectProblem(problem: Problem, options: { waitForDetail?: boolean } = {}) {
    if (options.waitForDetail === false && tryActivateCachedWorkspace({ platform: problem.platform, problemId: problem.id, language: currentLanguage.value })) return draftPath.value
    if (debugSession.value?.sessionId) await stopDebugSession()
    const path = await queueWorkspaceTransition(async () => {
      if (saveTimer) clearTimeout(saveTimer)
      if (currentProblem.value) void persistDraft(true).catch(e => { error.value = String(e) })
      captureWorkspace()
      prepareWorkspaceDetails()
      currentProblem.value = problem
      runResult.value = null
      debugResult.value = null
      breakpoints.value = []
      testCases.value = []
      activeTestCaseId.value = ''
      runInput.value = ''
      allTestRunSummary.value = null
      await loadCurrentDraft().catch(failWorkspaceDetails)
      if (options.waitForDetail !== false) {
        loadTestCases(problem)
        isLoadingTests.value = false
        isPreparingStatement.value = false
      }
      captureWorkspace()
      if (options.waitForDetail === false) scheduleWorkspaceDetails(problem)
      return draftPath.value
    })
    if (options.waitForDetail !== false) {
      await fetchProblemDetail(problem)
      if (isCurrentProblem(problem)) loadTestCases(problem)
    }
    return path
  }

  function updateCode(code: string) {
    if (code === currentCode.value) return
    currentCode.value = code
    draftDirty.value = true
    draftSaveStatus.value = 'saving'
    captureWorkspace()
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => persistDraft().catch((e) => { error.value = String(e) }), 500)
  }

  function resetCurrentCode() {
    updateCode(useSettingsStore().codeTemplates[currentLanguage.value])
  }

  async function setLanguage(lang: Language) {
    if (lang === currentLanguage.value) return
    if (debugSession.value?.sessionId) await stopDebugSession()
    await queueWorkspaceTransition(async () => {
      if (lang === currentLanguage.value) return
      if (saveTimer) clearTimeout(saveTimer)
      await persistDraft().catch(() => undefined)
      captureWorkspace()
      prepareWorkspaceDetails(testsReady)
      currentLanguage.value = lang
      runResult.value = null
      debugResult.value = null
      breakpoints.value = []
      await loadCurrentDraft()
      scheduleWorkspaceDetails(currentProblem.value!)
    })
  }

  async function runLocally(input = runInput.value) {
    if (!currentProblem.value || !currentCode.value.trim() || isRunning.value) return
    isRunning.value = true
    runSequence.value++
    runResult.value = null
    try {
      await persistDraft()
      const settings = useSettingsStore()
      const result = await invoke<RunResult>('run_code', {
        platform: currentProblem.value.platform,
        problemId: currentProblem.value.id,
        language: currentLanguage.value,
        code: currentCode.value,
        input,
        timeoutMs: Math.max(3000, (currentProblem.value.timeLimitMs ?? 2000) * 2),
        outputLineLimit: settings.outputLineLimit,
      })
      runResult.value = result
    } catch (e: any) {
      runResult.value = { success: false, stdout: '', stderr: String(e), compileFailed: false, exitCode: null, durationMs: 0, timedOut: false }
    } finally {
      isRunning.value = false
    }
  }

  async function executeTestCase(test: LocalTestCase) {
    test.status = 'running'
    test.actualOutput = ''
    test.stderr = ''
    test.compileFailed = false
    test.timedOut = false
    try {
      const settings = useSettingsStore()
      const result = await invoke<RunResult>('run_code', {
        platform: currentProblem.value!.platform,
        problemId: currentProblem.value!.id,
        language: currentLanguage.value,
        code: currentCode.value,
        input: test.input,
        timeoutMs: Math.max(3000, (currentProblem.value!.timeLimitMs ?? 2000) * 2),
        outputLineLimit: settings.outputLineLimit,
      })
      applyTestResult(test, result)
    } catch (e) {
      const message = String(e)
      test.stderr = message
      test.status = 'error'
      runResult.value = { success: false, stdout: '', stderr: message, compileFailed: false, exitCode: null, durationMs: 0, timedOut: false }
    }
  }

  function applyTestResult(test: LocalTestCase, result: RunResult) {
    runResult.value = result
    test.actualOutput = result.stdout
    test.stderr = result.stderr
    test.compileFailed = result.compileFailed
    test.durationMs = result.durationMs
    test.compileDurationMs = result.compileDurationMs
    test.timedOut = result.timedOut
    test.status = !result.success
      ? 'error'
      : test.expectedOutput.trim()
        ? (normalizeOutput(result.stdout) === normalizeOutput(test.expectedOutput) ? 'passed' : 'failed')
        : 'completed'
  }

  async function runTestCase(id: string) {
    if (!currentProblem.value || !currentCode.value.trim() || isRunning.value) return
    const test = testCases.value.find((candidate) => candidate.id === id)
    if (!test) return
    allTestRunSummary.value = null
    selectTestCase(id)
    isRunning.value = true
    runSequence.value++
    runResult.value = null
    try {
      await persistDraft()
      await executeTestCase(test)
      persistTestCases()
    } finally {
      isRunning.value = false
    }
  }

  async function runAllTestCases() {
    if (!currentProblem.value || !currentCode.value.trim() || isRunning.value || !testCases.value.length) return
    isRunning.value = true
    runSequence.value++
    runResult.value = null
    allTestRunSummary.value = { status: 'running', text: `运行中 0/${testCases.value.length}` }
    try {
      await persistDraft()
      for (const test of testCases.value) {
        test.status = 'running'
        test.actualOutput = ''
        test.stderr = ''
        test.compileFailed = false
        test.timedOut = false
      }
      allTestRunSummary.value = { status: 'running', text: `并行运行 ${testCases.value.length} 组…` }
      const settings = useSettingsStore()
      const results = await invoke<RunResult[]>('run_test_suite', {
        platform: currentProblem.value.platform,
        problemId: currentProblem.value.id,
        language: currentLanguage.value,
        code: currentCode.value,
        inputs: testCases.value.map((test) => test.input),
        timeoutMs: Math.max(3000, (currentProblem.value.timeLimitMs ?? 2000) * 2),
        outputLineLimit: settings.outputLineLimit,
      })
      results.forEach((result, index) => {
        const test = testCases.value[index]
        if (test) applyTestResult(test, result)
      })
      // A later successful test must not hide an earlier compiler/runtime diagnostic.
      runResult.value = selectWorkbenchResult(results)
      const lastTest = testCases.value[testCases.value.length - 1]
      if (lastTest) {
        activeTestCaseId.value = lastTest.id
        runInput.value = lastTest.input
      }
      persistTestCases()
      const firstFailureIndex = testCases.value.findIndex((test) => test.status === 'failed' || test.status === 'error')
      if (firstFailureIndex < 0) {
        allTestRunSummary.value = { status: 'passed', text: '✓ 通过' }
      } else {
        const failedTest = testCases.value[firstFailureIndex]
        const reason = failedTest.timedOut
          ? '运行超时'
          : failedTest.status === 'failed'
            ? '答案不同'
            : '运行错误'
        allTestRunSummary.value = { status: 'failed', text: `测试点 ${firstFailureIndex + 1} · ${reason}` }
      }
    } catch (e) {
      const message = String(e)
      allTestRunSummary.value = { status: 'failed', text: '运行全部失败' }
      error.value = message
      runResult.value = { success: false, stdout: '', stderr: message, compileFailed: false, exitCode: null, durationMs: 0, timedOut: false }
    } finally {
      isRunning.value = false
    }
  }

  function toggleBreakpoint(line: number) {
    const next = new Set(breakpoints.value)
    if (next.has(line)) next.delete(line)
    else next.add(line)
    breakpoints.value = [...next].sort((a, b) => a - b)
  }

  async function debugLocally() {
    if (!currentProblem.value || !currentCode.value.trim()) return
    debugInput.value = testCases.value.find((test) => test.id === activeTestCaseId.value)?.input ?? runInput.value
    debugError.value = ''
    runnerMode.value = 'debug'
  }

  async function startDebugSession() {
    if (!currentProblem.value || !currentCode.value.trim() || isDebugging.value) return
    if (debugSession.value?.sessionId) await stopDebugSession(false)
    isDebugging.value = true
    debugSession.value = null
    debugError.value = ''
    try {
      await persistDraft()
      debugSession.value = await invoke<DebugSessionState>('start_debug_session', {
        language: currentLanguage.value,
        code: currentCode.value,
        input: debugInput.value,
        breakpoints: breakpoints.value,
        watches: watchExpressions.value,
      })
    } catch (e) {
      debugError.value = String(e)
    } finally {
      isDebugging.value = false
    }
  }

  async function debugAction(action: 'continue' | 'next' | 'step' | 'finish' | 'inspect') {
    if (!debugSession.value?.sessionId || isDebugging.value || !debugSession.value.active) return
    isDebugging.value = true
    debugError.value = ''
    try {
      debugSession.value = await invoke<DebugSessionState>('debug_session_action', {
        sessionId: debugSession.value.sessionId,
        action,
        watches: watchExpressions.value,
        breakpoints: breakpoints.value,
      })
    } catch (e) {
      debugError.value = String(e)
    } finally {
      isDebugging.value = false
    }
  }

  async function addWatchExpression(expression: string) {
    const value = expression.trim()
    if (!value || watchExpressions.value.includes(value)) return
    watchExpressions.value.push(value)
    if (debugSession.value?.active) await debugAction('inspect')
  }

  async function removeWatchExpression(expression: string) {
    watchExpressions.value = watchExpressions.value.filter((item) => item !== expression)
    if (debugSession.value?.active) await debugAction('inspect')
  }

  async function stopDebugSession(closePanel = true) {
    const sessionId = debugSession.value?.sessionId
    debugSession.value = null
    debugError.value = ''
    if (sessionId) await invoke('stop_debug_session', { sessionId }).catch(() => undefined)
    if (closePanel) runnerMode.value = 'run'
  }

  // 最近一次提交的错误详情
  const lastSubmitError = ref<string | null>(null)

  /** 复制代码并打开 CF / AtCoder / QOJ 官方提交页，评测结果由用户确认。 */
  async function submitCode() {
    if (isSubmitting.value || !currentProblem.value || !currentCode.value.trim()) return
    if (cfManualConfirmation.value) {
      lastSubmitError.value = `请先确认 ${cfManualConfirmation.value.problemId} 的提交结果`
      return
    }
    isSubmitting.value = true
    lastSubmitError.value = null
    const submittedProblem = currentProblem.value
    const submittedTags = [...submittedProblem.tags]
    const submittedLanguage = currentLanguage.value
    const submittedCode = currentCode.value
    if ((submittedProblem.platform === 'codeforces' || submittedProblem.platform === 'qoj') && !(await ensureOjAccount(submittedProblem.platform))) { isSubmitting.value = false; return }
    const sub: Submission = {
      id: `SUB-${Date.now()}`,
      problemId: submittedProblem.id,
      status: 'Pending',
      language: submittedLanguage,
      timestamp: Date.now(),
      platform: submittedProblem.platform,
    }
    submissions.value.unshift(sub)
    await persistSubmissions().catch(() => undefined)

    try {
      if (!['codeforces', 'atcoder', 'qoj'].includes(submittedProblem.platform)) throw new Error('当前平台不支持辅助提交')
      await persistDraft()
      sub.message = submittedProblem.platform === 'codeforces'
        ? await invoke<string>('open_cf_manual_submit', { problemId: submittedProblem.id, code: submittedCode })
        : submittedProblem.platform === 'qoj'
          ? await invoke<string>('open_qoj_manual_submit', { problemId: submittedProblem.id, problemUrl: submittedProblem.url ?? qojProblemUrl(submittedProblem.id), code: submittedCode })
          : await invoke<string>('open_atcoder_manual_submit', { problemUrl: submittedProblem.url, code: submittedCode })
      cfManualConfirmation.value = { submissionId: sub.id, platform: submittedProblem.platform as 'codeforces' | 'atcoder' | 'qoj', problemId: submittedProblem.id, title: submittedProblem.title, tags: submittedTags, language: submittedLanguage, code: submittedCode }
      await persistSubmissions().catch(() => undefined)
    } catch (e: any) {
      sub.status = 'Failed'
      sub.message = typeof e === 'string' ? e : e?.message ?? '提交失败'
      lastSubmitError.value = typeof e === 'string' ? e : e?.message ?? '提交失败'
      await persistSubmissions().catch(() => undefined)
    } finally {
      isSubmitting.value = false
    }
  }

  async function confirmCfSubmission(accepted: boolean) {
    const confirmation = cfManualConfirmation.value
    if (!confirmation) return
    lastSubmitError.value = null
    const submission = submissions.value.find((item) => item.id === confirmation.submissionId)
    if (submission) {
      submission.status = accepted ? 'Accepted' : 'Failed'
      submission.message = accepted ? '用户确认官方提交已 AC' : '用户确认本次尚未 AC'
    }
    if (accepted) {
      await useLearningStore().recordAccepted(`${confirmation.platform}:${confirmation.problemId}`, confirmation.tags)
    }
    if (submission) {
      await saveSubmittedCodeVersion(confirmation.platform, confirmation.problemId, confirmation.language, confirmation.code, submission.timestamp, submission.status)
        .catch((cause) => { error.value = `提交成功，但自动保存代码版本失败：${String(cause)}` })
    }
    cfManualConfirmation.value = null
    await persistSubmissions().catch(() => undefined)
  }

  async function fetchLuoguRecordDetail(submission: Submission) {
    if (submission.platform !== 'luogu') throw new Error('只有洛谷提交记录支持查看测试点详情')
    if (!submission.remoteId) {
      // Old local records have no Luogu record id and must first be matched by
      // username. Records with an id can be opened directly; their own page is
      // the authoritative login/access check.
      if (!(await ensureOjAccount('luogu'))) throw new Error(lastSubmitError.value || '请先登录洛谷')
      submission.remoteId = await invoke<number>('find_luogu_record_id', {
        problemId: submission.problemId,
        username: luoguAccount.value,
        submittedAt: submission.timestamp,
      })
      await persistSubmissions().catch(() => undefined)
    }
    // The backend uses one record-reader window. Serialize manual reads and
    // automatic recovery so they cannot destroy each other's window.
    const request = luoguRecordQueue.catch(() => undefined).then(() => withOjDiagnostic('luogu', 'fetch-record-detail', () => invoke<string>('fetch_luogu_record_detail', { rid: submission.remoteId })))
    luoguRecordQueue = request
    const raw = await request
    const detail = JSON.parse(raw) as LuoguRecordDetail & { error?: string }
    if (detail.error) throw new Error(detail.error)
    if (Number(detail.recordId) !== submission.remoteId) throw new Error('返回的洛谷记录号不匹配，请重新查询')
    const concreteVerdict = resolveLuoguRecordVerdict(detail)
    if (concreteVerdict) {
      const newlyAccepted = concreteVerdict === 'Accepted' && submission.status !== 'Accepted'
      if (lastSubmitError.value === submission.message) lastSubmitError.value = null
      submission.status = concreteVerdict
      submission.message = undefined
      submission.score = detail.score ?? submission.score
      submission.timeMs = detail.timeMs ?? submission.timeMs
      submission.memoryBytes = detail.memoryBytes ?? submission.memoryBytes
      await persistSubmissions().catch(() => undefined)
      if (newlyAccepted) {
        const problem = [...problems.value, ...importedProblems.value, ...(currentProblem.value ? [currentProblem.value] : [])]
          .find(problem => problem.platform === 'luogu' && problem.id === submission.problemId)
        await useLearningStore().recordAccepted(`luogu:${submission.problemId}`, problem?.tags ?? [])
          .catch(cause => { error.value = `评测结果已更新，但学习进度保存失败：${String(cause)}` })
      }
    }
    return detail
  }

  return {
    isLoggedIn,
    luoguLoggedIn,
    atcoderLoggedIn,
    qojLoggedIn,
    cfAccount,
    luoguAccount,
    atcoderAccount,
    qojAccount,
    isRefreshingAccounts,
    isCfLoginOpening,
    isLuoguLoginOpening,
    isAtcoderLoginOpening,
    isQojLoginOpening,
    activeView,
    showProblemTags,
    isLoading,
    isSubmitting,
    isLoadingDetail,
    isLoadingTests,
    isPreparingStatement,
    isRunning,
    runSequence,
    runResult,
    debugResult,
    isDebugging,
    breakpoints,
    runnerMode,
    debugSession,
    debugInput,
    watchExpressions,
    debugError,
    toolchains,
    runInput,
    testCases,
    allTestRunSummary,
    activeTestCaseId,
    draftPath,
    editorDocumentKey,
    localStatement,
    contextFileName,
    draftSaveStatus,
    draftDirty,
    isFormatting,
    formatError,
    draftFiles,
    luoguCaptchaImage,
    luoguCaptcha,
    luoguCaptchaProblemId,
    cfManualConfirmation,
    lastSubmitError,
    error,
    problems,
    importedProblems,
    importUrl,
    isImporting,
    qojCatalogPage,
    fetchQojProblems,
    countQojCatalog,
    qojCatalogTotal,
    qojCountError,
    qojCountProgress,
    isCountingQoj,
    qojArchivePage,
    qojArchiveHistory,
    qojSelectedContest,
    isLoadingQojArchive,
    currentPlatform,
    currentProblem,
    currentCode,
    currentLanguage,
    submissions,
    searchQuery,
    minRating,
    maxRating,
    selectedTags,
    luoguTotal,
    luoguTags,
    luoguType,
    luoguDifficulty,
    isLoadingCatalog,
    isRefreshingCfCatalog,
    isRefreshingAtCoderCatalog,
    page,
    pageSize,
    allTags,
    filteredProblems,
    pagedProblems,
    totalPages,
    currentSubmissions,
    toggleTag,
    clearFilters,
    toggleProblemTags,
    applyProblemFilters,
    resetProblemFilters,
    setPage,
    loginViaBrowser,
    loginLuogu,
    loginExternalAccount,
    submitLuogu,
    cancelLuoguCaptcha,
    checkSession,
    refreshAccounts,
    initApp,
    fetchProblems,
    refreshCfCatalog,
    fetchAtCoderProblems,
    fetchQojArchive,
    openQojArchiveEntry,
    backQojArchive,
    openQojArchiveProblem,
    readQojContest,
    fetchLuoguProblems,
    importProblem,
    setPlatform,
    selectProblem,
    refreshCurrentProblem,
    addTestCase,
    removeTestCase,
    clearTestCases,
    selectTestCase,
    updateTestCase,
    updateCode,
    resetCurrentCode,
    setLanguage,
    runLocally,
    runTestCase,
    runAllTestCases,
    debugLocally,
    startDebugSession,
    debugAction,
    addWatchExpression,
    removeWatchExpression,
    stopDebugSession,
    toggleBreakpoint,
    persistDraft,
    loadDraftFiles,
    openDraftFile,
    createEmptyDraft,
    saveLocalStatement,
    tryActivateCachedWorkspace,
    workspacePathChanged,
    workspacePathDeleted,
    submitCode,
    confirmCfSubmission,
    fetchLuoguRecordDetail,
    openRecommendedProblem,
  }
})
