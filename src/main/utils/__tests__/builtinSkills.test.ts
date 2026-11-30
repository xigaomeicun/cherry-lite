import fs from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installBuiltinSkills } from '../builtinSkills'

vi.mock('node:fs/promises', () => ({
  default: {
    access: vi.fn(),
    readdir: vi.fn(),
    readlink: vi.fn()
  }
}))

vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/app'),
    getPath: vi.fn(() => '/userData'),
    getVersion: vi.fn(() => '2.0.0')
  }
}))

vi.mock('../asar', () => ({
  toAsarUnpackedPath: vi.fn((filePath: string) => filePath)
}))

const { mockSyncBuiltinSkill, mockList, mockUninstallBuiltinSkill } = vi.hoisted(() => ({
  mockSyncBuiltinSkill: vi.fn(),
  mockList: vi.fn(),
  mockUninstallBuiltinSkill: vi.fn()
}))

vi.mock('@main/ai/skills/SkillService', () => ({
  skillService: {
    syncBuiltinSkill: mockSyncBuiltinSkill,
    list: mockList,
    uninstallBuiltinSkill: mockUninstallBuiltinSkill
  }
}))

// Matches the stub in tests/main.setup.ts → mockApplicationFactory().getPath
const resourceSkillsPath = path.resolve('/mock/feature.agents.skills.builtin')
beforeEach(() => {
  vi.clearAllMocks()
  mockSyncBuiltinSkill.mockResolvedValue(false)
  mockList.mockResolvedValue([])
  mockUninstallBuiltinSkill.mockResolvedValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('installBuiltinSkills', () => {
  it('delegates builtin publication to SkillService with the resource path and app version', async () => {
    vi.mocked(fs.access).mockResolvedValueOnce(undefined)
    vi.mocked(fs.readdir).mockResolvedValueOnce([{ name: 'my-skill', isDirectory: () => true }] as any)

    await installBuiltinSkills()

    expect(mockSyncBuiltinSkill).toHaveBeenCalledWith('my-skill', path.join(resourceSkillsPath, 'my-skill'), '2.0.0')
  })

  it('should skip entries with path traversal in name', async () => {
    vi.mocked(fs.access).mockResolvedValueOnce(undefined)
    vi.mocked(fs.readdir).mockResolvedValueOnce([
      { name: '..', isDirectory: () => true },
      { name: '../etc', isDirectory: () => true }
    ] as any)

    await installBuiltinSkills()

    expect(mockSyncBuiltinSkill).not.toHaveBeenCalled()
  })

  it('should skip non-directory entries', async () => {
    vi.mocked(fs.access).mockResolvedValueOnce(undefined)
    vi.mocked(fs.readdir).mockResolvedValueOnce([{ name: 'README.md', isDirectory: () => false }] as any)

    await installBuiltinSkills()

    expect(mockSyncBuiltinSkill).not.toHaveBeenCalled()
  })

  it('uninstalls default-namespace builtins that left the resource bundle', async () => {
    vi.mocked(fs.access).mockResolvedValueOnce(undefined)
    vi.mocked(fs.readdir).mockResolvedValueOnce([{ name: 'cherry-browser', isDirectory: () => true }] as any)
    mockList.mockResolvedValueOnce([
      { source: 'builtin', folderName: 'cherry-browser', namespace: null },
      { source: 'builtin', folderName: 'cherry-computer', namespace: null },
      { source: 'builtin', folderName: 'code-mate-pi', namespace: 'code-cli:pi' },
      { source: 'local', folderName: 'cherry-computer', namespace: null }
    ])

    await installBuiltinSkills()

    expect(mockUninstallBuiltinSkill).toHaveBeenCalledWith('cherry-computer', null)
    expect(mockUninstallBuiltinSkill).toHaveBeenCalledTimes(1)
  })
})
