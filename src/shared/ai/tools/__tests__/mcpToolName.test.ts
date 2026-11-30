import { describe, expect, it } from 'vitest'

import {
  buildFunctionCallToolName,
  buildMcpBridgedToolName,
  buildMcpToolName,
  expandPiDisabledMcpTools,
  generateMcpToolFunctionName,
  parseFunctionCallToolName,
  toCamelCase,
  toWireServerName
} from '../mcpToolName'

describe('parseFunctionCallToolName', () => {
  it('splits a minted MCP id into server and tool parts', () => {
    expect(parseFunctionCallToolName('mcp__github__searchIssues')).toEqual({
      serverPart: 'github',
      toolPart: 'searchIssues'
    })
  })

  it('returns null for non-MCP and malformed names', () => {
    expect(parseFunctionCallToolName('Bash')).toBeNull()
    expect(parseFunctionCallToolName('mcp__github')).toBeNull()
    expect(parseFunctionCallToolName('mcp____tool')).toBeNull()
  })

  it('returns null for a missing name instead of throwing', () => {
    // Providers can open a tool_use block before the name is known.
    expect(parseFunctionCallToolName(undefined)).toBeNull()
  })
})

describe('toCamelCase', () => {
  it('should convert hyphenated strings', () => {
    expect(toCamelCase('my-server')).toBe('myServer')
    expect(toCamelCase('my-tool-name')).toBe('myToolName')
  })

  it('should convert underscored strings', () => {
    expect(toCamelCase('my_server')).toBe('myServer')
    expect(toCamelCase('search_issues')).toBe('searchIssues')
  })

  it('should handle mixed delimiters', () => {
    expect(toCamelCase('my-server_name')).toBe('myServerName')
  })

  it('should handle leading numbers by prefixing underscore', () => {
    expect(toCamelCase('123server')).toBe('_123server')
  })

  it('should handle special characters', () => {
    expect(toCamelCase('test@server!')).toBe('testServer')
    expect(toCamelCase('tool#name$')).toBe('toolName')
  })

  it('should trim whitespace', () => {
    expect(toCamelCase('  server  ')).toBe('server')
  })

  it('should handle empty string', () => {
    expect(toCamelCase('')).toBe('')
  })

  it('should handle uppercase snake case', () => {
    expect(toCamelCase('MY_SERVER')).toBe('myServer')
    expect(toCamelCase('SEARCH_ISSUES')).toBe('searchIssues')
  })

  it('should handle mixed case', () => {
    expect(toCamelCase('MyServer')).toBe('myserver')
    expect(toCamelCase('myTOOL')).toBe('mytool')
  })
})

describe('buildMcpToolName', () => {
  it('should build basic name with defaults', () => {
    expect(buildMcpToolName('github', 'search_issues')).toBe('github_searchIssues')
  })

  it('should handle undefined server name', () => {
    expect(buildMcpToolName(undefined, 'search_issues')).toBe('searchIssues')
  })

  it('should apply custom prefix and delimiter', () => {
    expect(buildMcpToolName('github', 'search', { prefix: 'mcp__', delimiter: '__' })).toBe('mcp__github__search')
  })

  it('should respect maxLength', () => {
    const result = buildMcpToolName('veryLongServerName', 'veryLongToolName', { maxLength: 20 })
    expect(result.length).toBeLessThanOrEqual(20)
  })

  it('should handle collision with existingNames', () => {
    const existingNames = new Set(['github_search'])
    const result = buildMcpToolName('github', 'search', { existingNames })
    expect(result).toBe('github_search1')
    expect(existingNames.has('github_search1')).toBe(true)
  })

  it('should respect maxLength when adding collision suffix', () => {
    const existingNames = new Set(['a'.repeat(20)])
    const result = buildMcpToolName('a'.repeat(20), '', { maxLength: 20, existingNames })
    expect(result.length).toBeLessThanOrEqual(20)
    expect(existingNames.has(result)).toBe(true)
  })

  it('should handle multiple collisions with maxLength', () => {
    const existingNames = new Set(['abcd', 'abc1', 'abc2'])
    const result = buildMcpToolName('abcd', '', { maxLength: 4, existingNames })
    expect(result).toBe('abc3')
    expect(result.length).toBeLessThanOrEqual(4)
  })
})

describe('generateMcpToolFunctionName', () => {
  it('should return format serverName_toolName in camelCase', () => {
    expect(generateMcpToolFunctionName('github', 'search_issues')).toBe('github_searchIssues')
  })

  it('should handle hyphenated names', () => {
    expect(generateMcpToolFunctionName('my-server', 'my-tool')).toBe('myServer_myTool')
  })

  it('should handle undefined server name', () => {
    expect(generateMcpToolFunctionName(undefined, 'search_issues')).toBe('searchIssues')
  })

  it('should handle collision detection', () => {
    const existingNames = new Set<string>()
    const first = generateMcpToolFunctionName('github', 'search', existingNames)
    const second = generateMcpToolFunctionName('github', 'search', existingNames)
    expect(first).toBe('github_search')
    expect(second).toBe('github_search1')
  })
})

describe('buildFunctionCallToolName', () => {
  describe('basic format', () => {
    it('should return format mcp__{server}__{tool} in camelCase', () => {
      const result = buildFunctionCallToolName('github', 'search_issues')
      expect(result).toBe('mcp__github__searchIssues')
    })

    it('should handle simple server and tool names', () => {
      expect(buildFunctionCallToolName('fetch', 'get_page')).toBe('mcp__fetch__getPage')
      expect(buildFunctionCallToolName('database', 'query')).toBe('mcp__database__query')
    })
  })

  describe('valid JavaScript identifier', () => {
    it('should always start with mcp__ prefix (valid JS identifier start)', () => {
      const result = buildFunctionCallToolName('123server', '456tool')
      expect(result).toMatch(/^mcp__/)
    })

    it('should handle hyphenated names with camelCase', () => {
      const result = buildFunctionCallToolName('my-server', 'my-tool')
      expect(result).toBe('mcp__myServer__myTool')
    })

    it('should be a valid JavaScript identifier', () => {
      const testCases = [
        ['github', 'create_issue'],
        ['my-server', 'fetch-data'],
        ['test@server', 'tool#name'],
        ['server.name', 'tool.action']
      ]

      for (const [server, tool] of testCases) {
        const result = buildFunctionCallToolName(server, tool)
        expect(result).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
      }
    })
  })

  describe('character sanitization', () => {
    it('should convert special characters to camelCase boundaries', () => {
      expect(buildFunctionCallToolName('my-server', 'my-tool-name')).toBe('mcp__myServer__myToolName')
      expect(buildFunctionCallToolName('test@server!', 'tool#name$')).toBe('mcp__testServer__toolName')
      expect(buildFunctionCallToolName('server.name', 'tool.action')).toBe('mcp__serverName__toolAction')
    })

    it('should handle spaces', () => {
      const result = buildFunctionCallToolName('my server', 'my tool')
      expect(result).toBe('mcp__myServer__myTool')
    })
  })

  describe('length constraints', () => {
    it('should not exceed 63 characters', () => {
      const longServerName = 'a'.repeat(50)
      const longToolName = 'b'.repeat(50)
      const result = buildFunctionCallToolName(longServerName, longToolName)
      expect(result.length).toBeLessThanOrEqual(63)
    })

    it('should not end with underscores after truncation', () => {
      const longServerName = 'a'.repeat(30)
      const longToolName = 'b'.repeat(30)
      const result = buildFunctionCallToolName(longServerName, longToolName)
      expect(result).not.toMatch(/_+$/)
      expect(result.length).toBeLessThanOrEqual(63)
    })

    it('mints distinct legacy ids for long server names with a shared prefix', () => {
      const serverA = `${'a'.repeat(60)}Alpha`
      const serverB = `${'a'.repeat(60)}Bravo`

      expect(buildFunctionCallToolName(serverA, 'toolX')).not.toBe(buildFunctionCallToolName(serverB, 'toolY'))
    })
  })

  describe('edge cases', () => {
    it('should handle empty server name', () => {
      const result = buildFunctionCallToolName('', 'tool')
      expect(result).toBe('mcp__tool')
    })

    it('should handle empty tool name', () => {
      const result = buildFunctionCallToolName('server', '')
      expect(result).toBe('mcp__server__')
    })

    it('should trim whitespace from names', () => {
      const result = buildFunctionCallToolName('  server  ', '  tool  ')
      expect(result).toBe('mcp__server__tool')
    })

    it('should handle mixed case by normalizing to lowercase first', () => {
      const result = buildFunctionCallToolName('MyServer', 'MyTool')
      expect(result).toBe('mcp__myserver__mytool')
    })

    it('should handle uppercase snake case', () => {
      const result = buildFunctionCallToolName('MY_SERVER', 'SEARCH_ISSUES')
      expect(result).toBe('mcp__myServer__searchIssues')
    })
  })

  describe('deterministic output', () => {
    it('should produce consistent results for same input', () => {
      const result1 = buildFunctionCallToolName('github', 'search_repos')
      const result2 = buildFunctionCallToolName('github', 'search_repos')
      expect(result1).toBe(result2)
    })

    it('should produce different results for different inputs', () => {
      const result1 = buildFunctionCallToolName('server1', 'tool')
      const result2 = buildFunctionCallToolName('server2', 'tool')
      expect(result1).not.toBe(result2)
    })
  })

  describe('real-world scenarios', () => {
    it('should handle GitHub MCP server', () => {
      expect(buildFunctionCallToolName('github', 'create_issue')).toBe('mcp__github__createIssue')
      expect(buildFunctionCallToolName('github', 'search_repositories')).toBe('mcp__github__searchRepositories')
    })

    it('should handle filesystem MCP server', () => {
      expect(buildFunctionCallToolName('filesystem', 'read_file')).toBe('mcp__filesystem__readFile')
      expect(buildFunctionCallToolName('filesystem', 'write_file')).toBe('mcp__filesystem__writeFile')
    })

    it('should handle hyphenated server names (common in npm packages)', () => {
      expect(buildFunctionCallToolName('cherry-fetch', 'get_page')).toBe('mcp__cherryFetch__getPage')
      expect(buildFunctionCallToolName('mcp-server-github', 'search')).toBe('mcp__mcpServerGithub__search')
    })

    it('should handle scoped npm package style names', () => {
      const result = buildFunctionCallToolName('@anthropic/mcp-server', 'chat')
      expect(result).toBe('mcp__AnthropicMcpServer__chat')
    })
  })
})

describe('buildMcpBridgedToolName', () => {
  /** A 36-char server name burns 43 of the 63-char budget, leaving 20 for the tool. */
  const UUID_SERVER = 'b96bc771-d4f0-49f0-bc55-f3feaa90c063'

  it('passes provider-safe wire names through untouched', () => {
    expect(buildMcpBridgedToolName('github', 'search_issues')).toBe('mcp__github__search_issues')
    expect(buildMcpBridgedToolName(UUID_SERVER, 'notion-fetch')).toBe(`mcp__${UUID_SERVER}__notion-fetch`)
  })

  it('exposes built-in @cherry servers under readable names instead of digest tags', () => {
    expect(buildMcpBridgedToolName('@cherry/browser', 'snapshot')).toBe('mcp__cherry-browser__snapshot')
    expect(buildMcpBridgedToolName('@cherry/fetch', 'fetch_html')).toBe('mcp__cherry-fetch__fetch_html')
  })

  it('digests a server that only carries a name another server owns on the wire', () => {
    const reservedServerNames = new Set(['cherry-tools', 'cherry-browser'])

    expect(buildMcpBridgedToolName('cherry-tools', 'web_search', { reservedServerNames })).toMatch(
      /^mcp__s[0-9a-f]{8}__webSearch_[0-9a-f]{4}$/
    )
    // The owner of the alias keeps the readable name, and unrelated servers are untouched.
    expect(buildMcpBridgedToolName('@cherry/browser', 'snapshot', { reservedServerNames })).toBe(
      'mcp__cherry-browser__snapshot'
    )
    expect(buildMcpBridgedToolName('github', 'search_issues', { reservedServerNames })).toBe(
      'mcp__github__search_issues'
    )
  })

  it('spends the lossy budget on the tool name, not the server name', () => {
    const name = buildMcpBridgedToolName(UUID_SERVER, 'notion-create-database')

    expect(name).toMatch(/^mcp__s[0-9a-f]{8}__notionCreateDatabase_[0-9a-f]{4}$/)
    expect(name.length).toBeLessThanOrEqual(63)
  })

  it('keeps every real Notion tool readable, including the longest', () => {
    for (const tool of [
      'notion-create-database',
      'notion-update-data-source',
      'notion-list-private-pages',
      'notion-get-tool-access',
      'notion-query-data-sources',
      'notion-query-multiple-data-sources'
    ]) {
      const name = buildMcpBridgedToolName(UUID_SERVER, tool)
      expect(name).toContain(toCamelCase(tool))
      expect(name.length).toBeLessThanOrEqual(63)
    }
  })

  it('keeps same-prefix siblings distinct via the tool digest', () => {
    const prefix = 'tool with a shared prefix '.repeat(4)
    const first = buildMcpBridgedToolName('server', `${prefix}first`)
    const second = buildMcpBridgedToolName('server', `${prefix}second`)

    expect(first).not.toBe(second)
    expect(first).toMatch(/_[a-f0-9]{12}$/)
    expect(first.length).toBeLessThanOrEqual(63)
  })

  it('separates two servers whose tool names are identical', () => {
    expect(buildMcpBridgedToolName(UUID_SERVER, 'notion-create-database')).not.toBe(
      buildMcpBridgedToolName('c46a7e11-2f0d-4a91-8b3e-77de5c904a2f', 'notion-create-database')
    )
  })

  it('falls back to the fully-lossy shape when the tool name alone overflows', () => {
    const name = buildMcpBridgedToolName('server', 'x'.repeat(200))

    expect(name.length).toBeLessThanOrEqual(63)
    expect(name).toMatch(/_[a-f0-9]{12}$/)
  })

  it('never merges identities for a non-ASCII tool name that slugs to nothing', () => {
    // `toCamelCase` drops CJK, so the readable branch cannot run — the digest tail
    // is the only thing left holding the identity apart.
    const first = buildMcpBridgedToolName('server', '创建页面')
    const second = buildMcpBridgedToolName('server', '删除页面')

    expect(first).not.toBe(second)
    expect(first).toMatch(/_[a-f0-9]{12}$/)
    expect(first.length).toBeLessThanOrEqual(63)
  })

  it('emits only provider-safe characters for a long server name', () => {
    expect(buildMcpBridgedToolName(UUID_SERVER, 'notion-create-database')).toMatch(/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/)
  })
})

describe('expandPiDisabledMcpTools', () => {
  const toPiName = (serverId: string, toolName: string) => `mcp__${serverId}__${toolName}`
  const server = {
    id: 'srv-uuid',
    name: 'GitHub',
    tools: [{ name: 'search_issues' }]
  }

  it('expands a UUID-stored disable to the current Pi wire name', () => {
    expect(expandPiDisabledMcpTools(['mcp__srv-uuid__search_issues'], [server], toPiName)).toEqual(
      expect.arrayContaining(['mcp__srv-uuid__search_issues'])
    )
  })

  it('expands a display-name disable and keeps the stored id', () => {
    const stored = buildFunctionCallToolName('GitHub', 'search_issues')
    const expanded = expandPiDisabledMcpTools([stored], [server], toPiName)
    expect(expanded).toEqual(expect.arrayContaining([stored, 'mcp__srv-uuid__search_issues']))
  })

  it('maps @cherry/* display names through toWireServerName', () => {
    expect(toWireServerName('@cherry/browser')).toBe('cherry-browser')
    const builtin = { id: 'builtin-id', name: '@cherry/browser', tools: [{ name: 'snapshot' }] }
    const stored = buildFunctionCallToolName('cherry-browser', 'snapshot')
    expect(expandPiDisabledMcpTools([stored], [builtin], toPiName)).toEqual(
      expect.arrayContaining([stored, 'mcp__builtin-id__snapshot'])
    )
  })
})
