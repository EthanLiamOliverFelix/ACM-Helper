// @vitest-environment happy-dom
import { invoke } from '@tauri-apps/api/core'
import { createPinia } from 'pinia'
import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import { SKILL_BY_ID } from '../data/skillTree'
import { useAiStore } from '../stores/aiStore'
import { useLearningStore } from '../stores/learningStore'
import type { SkillPlanProblem } from '../types'
import LearningPanel from './LearningPanel.vue'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('../stores/aiStore', () => ({ useAiStore: () => ({ generateSkillPlan }) }))
vi.mock('../stores/problemStore', () => ({ useProblemStore: () => ({}) }))
vi.mock('../stores/problemSetStore', () => ({ useProblemSetStore: () => ({}) }))
vi.mock('./PracticeStatistics.vue', () => ({ default: {} }))
vi.mock('./AlgorithmOverview.vue', () => ({ default: {} }))

const generateSkillPlan = vi.fn<ReturnType<typeof useAiStore>['generateSkillPlan']>()

it.each([
  [0, 'left open'],
  [0, 'closed'],
  [0, 'switched'],
  [1, 'left open'],
  [1, 'closed'],
  [1, 'switched'],
  [2, 'closed'],
  [2, 'switched'],
] as const)('saves to the original skill with %i existing pages when its dialog is %s', async (existingPageCount, dialog) => {
  const pinia = createPinia()
  const learning = useLearningStore(pinia)
  vi.mocked(invoke).mockReset()
  generateSkillPlan.mockReset()
  vi.mocked(invoke).mockResolvedValueOnce({ masteredSkills: ['complexity', 'sorting'] })
  await learning.init()

  const original: SkillPlanProblem = {
    platform: 'luogu',
    id: 'P3367',
    title: 'Union Find',
    url: 'https://www.luogu.com.cn/problem/P3367',
    reason: 'Practice',
  }
  const second = { ...original, id: 'P1551', title: 'Relatives', url: 'https://www.luogu.com.cn/problem/P1551' }
  const generated = { ...original, id: 'P1955', title: 'Program Analysis', url: 'https://www.luogu.com.cn/problem/P1955' }
  const twoPointers = { ...original, id: 'P1102', title: 'Pair Counting', url: 'https://www.luogu.com.cn/problem/P1102' }
  const existingProblems = [original, second].slice(0, existingPageCount)
  for (const problem of existingProblems) await learning.generateSkillPlan('dsu', async () => [problem])
  await learning.generateSkillPlan('two-pointers', async () => [twoPointers])

  let resolveResponse!: (problems: SkillPlanProblem[]) => void
  generateSkillPlan.mockReturnValueOnce(new Promise((resolve) => { resolveResponse = resolve }))
  const host = document.createElement('div')
  const app = createApp(LearningPanel).use(pinia)
  app.mount(host)

  function clickSkill(skillId: string) {
    const skill = SKILL_BY_ID.get(skillId)!
    const button = [...host.querySelectorAll<HTMLButtonElement>('.skill-node')]
      .find((candidate) => candidate.querySelector('strong')?.textContent === skill.name)
    expect(button).toBeDefined()
    button!.click()
  }

  try {
    clickSkill('dsu')
    await nextTick()
    if (existingPageCount > 0) host.querySelector<HTMLButtonElement>('.plan-generate')!.click()
    expect(generateSkillPlan).toHaveBeenCalledWith(SKILL_BY_ID.get('dsu'))
    if (dialog !== 'left open') {
      host.querySelector<HTMLButtonElement>('.plan-close')!.click()
      await nextTick()
    }
    if (dialog === 'switched') {
      clickSkill('two-pointers')
      await nextTick()
      expect(host.querySelector<HTMLButtonElement>('.plan-generate')!.disabled).toBe(true)
    }

    resolveResponse([generated])
    await vi.waitFor(() => expect(learning.generatingSkillId).toBeNull())

    expect(host.querySelector('.plan-error')).toBeNull()
    expect(learning.plansFor('two-pointers').map((plan) => plan.problems)).toEqual([[twoPointers]])
    const expectedPages = [...existingProblems, generated].map((problem) => [problem])
    expect(learning.plansFor('dsu').map((plan) => plan.problems)).toEqual(expectedPages)
    expect(learning.profile.skillPlans.dsu.skillId).toBe('dsu')
    expect(invoke).toHaveBeenLastCalledWith('save_learning_profile', {
      profile: expect.objectContaining({
        skillPlanPages: {
          dsu: expectedPages.map((problems) => expect.objectContaining({ skillId: 'dsu', problems })),
          'two-pointers': [expect.objectContaining({ skillId: 'two-pointers', problems: [twoPointers] })],
        },
      }),
    })
    if (dialog === 'closed') {
      expect(learning.selectedSkillId).toBeNull()
      expect(host.querySelector('.plan-modal')).toBeNull()
    }
    if (dialog === 'switched') {
      expect(learning.selectedSkillId).toBe('two-pointers')
      expect(host.querySelector('.plan-list')?.textContent).toContain(twoPointers.id)
      expect(host.querySelector('.plan-list')?.textContent).not.toContain(generated.id)
      host.querySelector<HTMLButtonElement>('.plan-close')!.click()
      await nextTick()
    }
    if (dialog !== 'left open') {
      clickSkill('dsu')
      await nextTick()
    }
    expect(learning.selectedSkillId).toBe('dsu')
    expect(host.querySelector('.plan-list')?.textContent).toContain(generated.id)
  } finally {
    app.unmount()
  }
})

it('confirms deletion of the displayed page and keeps the neighboring page selected', async () => {
  const pinia = createPinia()
  const learning = useLearningStore(pinia)
  const pages = ['P3367', 'P1551', 'P1955', 'P1892'].map((id, index) => ({
    skillId: 'dsu',
    generatedAt: index + 1,
    problems: [{ platform: 'luogu', id, title: id, url: `https://www.luogu.com.cn/problem/${id}` }],
  }))
  vi.mocked(invoke).mockReset()
  vi.mocked(invoke).mockResolvedValueOnce({
    masteredSkills: ['complexity'],
    skillPlans: { dsu: pages[3] },
    skillPlanPages: { dsu: pages },
  })
  await learning.init()
  learning.openSkillPlan('dsu')

  const host = document.createElement('div')
  const app = createApp(LearningPanel).use(pinia)
  app.mount(host)
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
  vi.stubGlobal('confirm', confirm)

  try {
    const previous = host.querySelector<HTMLButtonElement>('.plan-pager__navigation button')!
    previous.click()
    await nextTick()
    previous.click()
    await nextTick()
    const deleteButton = host.querySelector<HTMLButtonElement>('.plan-delete')!
    deleteButton.click()
    expect(confirm).toHaveBeenLastCalledWith('确认删除「并查集」的第 2 页题单吗？')
    expect(learning.plansFor('dsu')).toEqual(pages)
    expect(invoke).not.toHaveBeenCalledWith('save_learning_profile', expect.anything())

    deleteButton.click()
    await vi.waitFor(() => expect(learning.isDeletingPlanPage).toBe(false))
    expect(learning.plansFor('dsu')).toEqual([pages[0], pages[2], pages[3]])
    expect(host.querySelector('.plan-pager__navigation span')?.textContent).toContain('2 / 3')
    expect(host.querySelector('.plan-list')?.textContent).toContain('P1955')
  } finally {
    vi.unstubAllGlobals()
    app.unmount()
  }
})
