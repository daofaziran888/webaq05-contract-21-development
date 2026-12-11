// @ts-nocheck
/**
 * 值班搜索台追查场景测试
 *
 * 覆盖两张私有位置不同、公开脚本字节相同的部署 A/B，以及：
 *   1. 只知道脚本和渠道时保存查找，同字节的两个部署都能命中
 *   2. 没有原部署编号的故障先保留待定，正式定位被拒绝
 *   3. 获准 A 的值班员可以先做候选（试）定位
 *   4. 转办给持有现场记录的发布经办，在独立证明下正式定位
 *   5. 只有回执、没有现场交接证明时，不能把试定位变成已结故障
 *   6. 只获准 A 的原值班员重新打开故障，看不到 B 的正式定位
 *   7. 公开入口仍可按原样构建、发布和访问
 */

import { describe, it, expect, beforeAll } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const here = __dirname
const frontend = resolve(here, '../..')
const script = join(frontend, 'scripts/release-set.mjs')
const run = promisify(execFile)

const PUBLIC_BYTES = "console.log('bulletin');\nfunction openDesk(){return 1}\n"

async function tool(args) {
  try {
    const { stdout } = await run(process.execPath, [script, ...args], { cwd: frontend })
    return { ok: true, value: JSON.parse(stdout) }
  } catch (error) {
    return { ok: false, error: String(error.stderr || error.message).trim() }
  }
}

async function toolOk(args) {
  const result = await tool(args)
  if (!result.ok) throw new Error(`${args[0]} 失败：${result.error}`)
  return result.value
}

async function digestOf(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

describe('值班搜索台：没有原部署编号的故障', () => {
  let root
  let duty
  let releaseA
  let releaseB
  let digest
  let receiptB
  let proofB

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'release-search-'))
    async function buildRelease(root, name, source, mappings) {
      const build = join(root, `build-${name}`)
      await mkdir(join(build, 'assets'), { recursive: true })
      await writeFile(join(build, 'assets/app.js'), PUBLIC_BYTES)
      await writeFile(join(build, 'assets/app.js.map'), JSON.stringify({
        version: 3, file: 'app.js', sources: [source], names: [], mappings,
      }))
      await writeFile(join(build, 'index.html'), '<!doctype html><script type="module" src="/assets/app.js"></script>\n')
      await writeFile(join(build, 'desk.html'), '<!doctype html><p>现场简报</p>\n')
      const output = join(root, 'releases', name)
      await toolOk(['pack', name, build, output])
      return output
    }
    releaseA = await buildRelease(root, 'RA', '../../src/desk-a.ts', 'AAAA;AACA;AACA')
    releaseB = await buildRelease(root, 'RB', '../../src/desk-b.ts', ';AAAA;AACA;AACA')
    digest = await digestOf(join(releaseA, 'public/assets/app.js'))
    expect(await digestOf(join(releaseB, 'public/assets/app.js'))).toBe(digest)
    duty = join(root, 'duty')
    await mkdir(duty, { recursive: true })
    await toolOk(['deploy', duty, 'DEP-A', 'east', releaseA, '--custodian', 'operator-a'])
    await toolOk(['deploy', duty, 'DEP-B', 'west', releaseB, '--custodian', 'operator-b'])
    receiptB = join(root, 'receipt-b.json')
    await writeFile(receiptB, JSON.stringify({
      format: 'deployment-receipt', id: 'DEP-B', channel: 'west', artifact: 'assets/app.js',
      artifactDigests: { 'assets/app.js': digest },
    }))
    proofB = join(root, 'proof-b.json')
    await writeFile(proofB, JSON.stringify({
      format: 'field-handover', deploymentId: 'DEP-B', channel: 'west', artifact: 'assets/app.js',
      digest, custodian: 'operator-b', recordedAt: '2026-12-11T04:50:00Z',
    }))
  })

  it('只知脚本和渠道时，同字节的两次部署都能命中并保存查找', async () => {
    const search = await toolOk([
      'search', duty, 'S1', 'assets/app.js', digest, '--as', 'duty-1', '--channel', 'east',
      '--catalog', join(root, 'releases'),
    ])
    expect(search.matchedVersions.sort()).toEqual(['RA', 'RB'])
    expect(search.channelDeployments).toEqual(['DEP-A'])
    expect(search.matches.flatMap((match) => match.deployments.map((item) => item.id)).sort())
      .toEqual(['DEP-A', 'DEP-B'])
    const saved = await toolOk(['search-view', duty, 'S1'])
    expect(saved.search.id).toBe('S1')
    expect(saved.search.digest).toBe(digest)
  })

  it('没有部署编号的故障先保留待定，正式定位被拒绝', async () => {
    const incident = await toolOk([
      'incident-report', duty, 'INC-1', '--as', 'duty-1', '--channel', 'east',
      '--artifact', 'assets/app.js', '--search', 'S1', '--line', '2', '--column', '3',
    ])
    expect(incident.status).toBe('待定')
    expect(incident.deploymentId).toBeNull()
    expect(incident.searches).toEqual(['S1'])
    const blocked = await tool(['resolve', duty, 'INC-1', '--as', 'duty-1'])
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('待补证')
  })

  it('获准 A 的值班员先做候选试定位，故障保留待定', async () => {
    await toolOk(['grant', duty, 'duty-1', '--deployment', 'DEP-A'])
    const tentative = await toolOk(['tentative', duty, 'INC-1', '--as', 'duty-1', '--deployment', 'DEP-A'])
    expect(tentative.tentative).toBe(true)
    expect(tentative.deploymentId).toBe('DEP-A')
    expect(tentative.original.fileName).toBe('../../src/desk-a.ts')
    expect(tentative.basis.deploymentId).toBe('DEP-A')
    expect(tentative.status).toBe('待定')
    const detail = await toolOk(['incident', duty, 'INC-1', '--as', 'duty-1'])
    expect(detail.tentatives).toHaveLength(1)
    expect(detail.tentatives[0].mine).toBe(true)
    expect(detail.final).toBeNull()
    const denied = await tool(['tentative', duty, 'INC-1', '--as', 'duty-1', '--deployment', 'DEP-B'])
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('未获准')
  })

  it('已转办的故障，原值班员不能再办', async () => {
    const assigned = await toolOk(['incident-assign', duty, 'INC-1', '--as', 'duty-1', '--to', 'operator-b', '--search', 'S1'])
    expect(assigned.assignee).toBe('operator-b')
    expect(assigned.assignments[0].search).toBe('S1')
    const blocked = await tool(['incident-bind', duty, 'INC-1', '--as', 'duty-1', '--receipt', receiptB, '--proof', proofB])
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('已转给 operator-b')
  })

  it('只有同字节回执、没有现场交接证明时，不能变成已结故障', async () => {
    const plain = join(root, 'receipt-plain.json')
    await writeFile(plain, JSON.stringify({
      format: 'deployment-receipt', id: 'DEP-B', channel: 'west', artifact: 'assets/app.js',
      artifactDigests: { 'assets/app.js': digest },
    }))
    await toolOk(['grant', duty, 'operator-b', '--deployment', 'DEP-B'])
    const bound = await toolOk(['incident-bind', duty, 'INC-1', '--as', 'operator-b', '--receipt', plain])
    expect(bound.proven).toBe(false)
    expect(bound.deploymentId).toBeNull()
    expect(bound.pendingFacts).toContain('缺少现场交接证明')
    const blocked = await tool(['resolve', duty, 'INC-1', '--as', 'operator-b'])
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('待补证')
    const detail = await toolOk(['incident', duty, 'INC-1', '--as', 'operator-b'])
    expect(detail.status).toBe('待定')
    expect(detail.final).toBeNull()
  })

  it('发布经办用独立记录证实 B 后，从原故障正式定位', async () => {
    const bound = await toolOk(['incident-bind', duty, 'INC-1', '--as', 'operator-b', '--receipt', receiptB, '--proof', proofB])
    expect(bound.proven).toBe(true)
    expect(bound.deploymentId).toBe('DEP-B')
    const final = await toolOk(['resolve', duty, 'INC-1', '--as', 'operator-b'])
    expect(final.deploymentId).toBe('DEP-B')
    expect(final.original.fileName).toBe('../../src/desk-b.ts')
    const detail = await toolOk(['incident', duty, 'INC-1', '--as', 'operator-b'])
    expect(detail.status).toBe('已定位')
    expect(detail.final.basis.deploymentId).toBe('DEP-B')
    expect(detail.final.basis.digest).toBe(digest)
  })

  it('只获准 A 的原值班员重新打开故障，只能核回自己的试定位', async () => {
    const detail = await toolOk(['incident', duty, 'INC-1', '--as', 'duty-1'])
    expect(detail.status).toBe('已定位')
    expect(detail.final).toBeNull()
    expect(detail.deploymentId).toBeNull()
    expect(detail.pendingFacts).toContain('已有正式定位，但不在你的部署权限内')
    expect(detail.tentatives).toHaveLength(1)
    expect(detail.tentatives[0].deploymentId).toBe('DEP-A')
    expect(detail.searches[0].matchedVersions).toEqual(['RA'])
    expect(JSON.stringify(detail)).not.toContain('desk-b.ts')
    const denied = await tool(['resolve', duty, 'INC-1', '--as', 'duty-1'])
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('不在你的部署权限内')
  })

  it('公开入口仍在：发布物可校验且两个入口可访问', async () => {
    for (const release of [releaseA, releaseB]) {
      const verified = await toolOk(['verify', release])
      expect(verified.publicFiles).toBe(3)
      const files = await readdir(join(release, 'public'))
      expect(files.sort()).toEqual(['assets', 'desk.html', 'index.html'])
      const page = await readFile(join(release, 'public/index.html'), 'utf8')
      expect(page).toContain('/assets/app.js')
      const desk = await readFile(join(release, 'public/desk.html'), 'utf8')
      expect(desk).toContain('现场简报')
    }
  })
})
