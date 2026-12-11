import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { SourceMap } from 'node:module'

const entryNames = ['index.html', 'desk.html']

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = prefix + entry.name
    if (entry.isDirectory()) {
      files.push(...await listFiles(join(directory, entry.name), `${path}/`))
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new Error(`发布目录仅接受常规文件：${path}`)
    }
  }
  return files.sort()
}

function releaseId(version) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version)) throw new Error('发布编号无效')
  return version
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function writeArtifact(directory, path, bytes) {
  const output = join(directory, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes, { flag: 'wx' })
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'))
}

function isWithin(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..')
}

function checkPublicFile(path, bytes) {
  if (/\.map$/i.test(path)) throw new Error(`公开发布物含有调试映射：${path}`)
  if (!/\.(?:html|m?js|css)$/i.test(path)) return
  if (/(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(bytes.toString('utf8'))) {
    throw new Error(`公开发布物引用了调试映射：${path}`)
  }
}

async function pack(version, build, output) {
  releaseId(version)
  if (isWithin(build, output) || isWithin(output, build)) throw new Error('构建目录与交接目录必须分开')
  const files = await listFiles(build)
  for (const entry of entryNames) {
    if (!files.includes(entry)) throw new Error(`构建缺少入口：${entry}`)
  }
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.release-set-'))
  try {
    const publicRoot = join(stage, 'public')
    const privateRoot = join(stage, 'private')
    await mkdir(publicRoot)
    await mkdir(privateRoot, { mode: 0o700 })
    const artifacts = Object.create(null)
    const maps = Object.create(null)
    for (const file of files) {
      const bytes = await readFile(join(build, file))
      if (/\.map$/i.test(file)) {
        const generated = file.slice(0, -4)
        if (!files.includes(generated)) throw new Error(`调试映射缺少对应发布物：${file}`)
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (parsed.version !== 3 || !Array.isArray(parsed.sources)) throw new Error(`调试映射格式无效：${file}`)
        maps[generated] = { path: file, sha256: sha256(bytes), sourceCount: parsed.sources.length }
        await writeArtifact(privateRoot, file, bytes)
      } else {
        checkPublicFile(file, bytes)
        artifacts[file] = { sha256: sha256(bytes), bytes: bytes.length }
        await writeArtifact(publicRoot, file, bytes)
      }
    }
    const manifest = { format: 1, version, entries: entryNames, artifacts, maps }
    await writeFile(join(stage, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    await verify(stage)
    await rename(stage, output)
    return { version, publicFiles: Object.keys(artifacts).length, privateMaps: Object.keys(maps).length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function verify(directory) {
  const manifest = await readManifest(directory)
  if (manifest.format !== 1) throw new Error('该版本的交接档案无法读取')
  releaseId(manifest.version)
  const publicRoot = join(directory, 'public')
  const privateRoot = join(directory, 'private')
  const publicFiles = await listFiles(publicRoot)
  const privateFiles = await listFiles(privateRoot)
  if (publicFiles.length !== Object.keys(manifest.artifacts).length) throw new Error('公开文件数与交接记录不符')
  if (privateFiles.length !== Object.keys(manifest.maps).length) throw new Error('私有映射数与交接记录不符')
  for (const entry of entryNames) {
    if (!publicFiles.includes(entry)) throw new Error(`公开目录缺少入口：${entry}`)
  }
  for (const path of publicFiles) {
    const bytes = await readFile(join(publicRoot, path))
    checkPublicFile(path, bytes)
    const identity = Object.hasOwn(manifest.artifacts, path) ? manifest.artifacts[path] : null
    if (!identity || identity.bytes !== bytes.length || identity.sha256 !== sha256(bytes)) {
      throw new Error(`公开文件与交接记录不符：${path}`)
    }
  }
  for (const path of privateFiles) {
    const generated = path.slice(0, -4)
    const identity = Object.hasOwn(manifest.maps, generated) ? manifest.maps[generated] : null
    if (!path.endsWith('.map') || !identity || identity.path !== path || !publicFiles.includes(generated)) {
      throw new Error(`私有映射缺少匹配的公开文件：${path}`)
    }
    if (identity.sha256 !== sha256(await readFile(join(privateRoot, path)))) {
      throw new Error(`私有映射与交接记录不符：${path}`)
    }
  }
  return { version: manifest.version, publicFiles: publicFiles.length, privateMaps: privateFiles.length }
}

async function readMap(directory, artifact) {
  const verified = await verify(directory)
  const { maps } = await readManifest(directory)
  if (!Object.hasOwn(maps, artifact)) throw new Error(`该发布没有此公开文件的调试映射：${artifact}`)
  const bytes = await readFile(join(directory, 'private', maps[artifact].path), 'utf8')
  return { version: verified.version, artifact, map: JSON.parse(bytes) }
}

async function sources(directory, artifact) {
  const data = await readMap(directory, artifact)
  return { version: data.version, artifact, sources: data.map.sources }
}

function parsePosition(lineText, columnText) {
  const line = Number(lineText)
  const column = Number(columnText)
  if (!/^[1-9]\d*$/.test(lineText) || !/^[1-9]\d*$/.test(columnText) ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) throw new Error('行列从 1 开始计数')
  return { line, column }
}

async function trace(directory, artifact, lineText, columnText) {
  const { line, column } = parsePosition(lineText, columnText)
  const data = await readMap(directory, artifact)
  const script = await readFile(join(directory, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
  const original = new SourceMap(data.map).findOrigin(line, column)
  if (!original.fileName || original.lineNumber < 1 || original.columnNumber < 1) throw new Error('该发布位置没有源码坐标')
  return { version: data.version, artifact, line, column, original }
}

async function compare(previous, candidate) {
  const [before, after] = await Promise.all([verify(previous), verify(candidate)])
  const [a, b] = await Promise.all([readManifest(previous), readManifest(candidate)])
  const fileChanges = []
  for (const path of [...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)])].sort()) {
    const oldFile = a.artifacts[path]
    const newFile = b.artifacts[path]
    const oldMap = a.maps[path]
    const newMap = b.maps[path]
    const publicChange = !oldFile ? 'added' : !newFile ? 'removed' : oldFile.sha256 === newFile.sha256 ? 'same' : 'changed'
    const privateChange = !oldMap && !newMap ? 'none' : !oldMap ? 'added' : !newMap ? 'removed' : oldMap.sha256 === newMap.sha256 ? 'same' : 'changed'
    fileChanges.push({ path, publicChange, privateChange })
  }
  return { previous: before.version, candidate: after.version, fileChanges }
}

async function locate(catalog, artifact, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  const entries = await readdir(catalog, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(catalog, entry.name)
    let manifest
    try {
      manifest = await readManifest(directory)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!Object.hasOwn(manifest.artifacts, artifact) || manifest.artifacts[artifact].sha256 !== digest) continue
    await verify(directory)
    matches.push({ version: manifest.version, directory: entry.name, hasPrivateMap: Object.hasOwn(manifest.maps, artifact) })
  }
  matches.sort((a, b) => a.directory.localeCompare(b.directory))
  return { artifact, digest, matches }
}

async function loadRecord(root, category, id) {
  return JSON.parse(await readFile(join(root, category, `${releaseId(id)}.json`), 'utf8'))
}

async function putRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeArtifact(directory, `${releaseId(id)}.json`, JSON.stringify(value, null, 2) + '\n')
  return value
}

async function saveRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${releaseId(id)}.json`), JSON.stringify(value, null, 2) + '\n')
  return value
}

async function loadRecordIfAny(root, category, id) {
  try {
    return await loadRecord(root, category, id)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function listRecordIds(root, category) {
  try {
    const entries = await readdir(join(root, category), { withFileTypes: true })
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name.slice(0, -5)).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

const flagNames = new Set(['--as', '--custodian', '--to', '--search', '--receipt', '--proof', '--file', '--digest', '--channel', '--artifact', '--deployment', '--catalog', '--line', '--column'])

function splitArgs(args) {
  const positional = []
  const flags = {}
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index]
    if (flagNames.has(item)) {
      const value = args[index + 1]
      if (value === undefined || flagNames.has(value)) throw new Error(`${item} 缺少取值`)
      flags[item.slice(2)] = value
      index += 1
    } else if (item.startsWith('--')) {
      throw new Error(`无法识别的选项：${item}`)
    } else {
      positional.push(item)
    }
  }
  return { positional, flags }
}

function operatorOf(flags) {
  if (!flags.as) throw new Error('该操作需要 --as <经办人>')
  return releaseId(flags.as)
}

function publicArtifact(path) {
  if (!path || path.startsWith('/') || path.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(path)) {
    throw new Error(`公开脚本路径无效：${path}`)
  }
  return path
}

async function readClearance(root, operator) {
  const record = await loadRecordIfAny(root, 'clearances', operator)
  return new Set(Array.isArray(record?.deployments) ? record.deployments.map(String) : [])
}

async function grantClearance(root, operator, deploymentId) {
  releaseId(operator)
  releaseId(deploymentId)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const existing = await loadRecordIfAny(root, 'clearances', operator)
  const deployments = new Set(Array.isArray(existing?.deployments) ? existing.deployments.map(String) : [])
  deployments.add(deploymentId)
  return saveRecord(root, 'clearances', operator, {
    operator, deployments: [...deployments].sort(),
    updatedAt: new Date().toISOString(),
  })
}

async function deploymentAccess(root, operator, deploymentId) {
  const deployment = await loadRecordIfAny(root, 'deployments', deploymentId)
  if (!deployment) return { deployment: null, allowed: false }
  if (deployment.custodian && deployment.custodian === operator) return { deployment, allowed: true }
  if (!operator) return { deployment, allowed: false }
  const clearance = await readClearance(root, operator)
  return { deployment, allowed: clearance.has(deploymentId) }
}

async function requireDeploymentAccess(root, operator, deploymentId) {
  const { deployment, allowed } = await deploymentAccess(root, operator, deploymentId)
  if (!deployment) throw new Error(`没有编号为 ${deploymentId} 的发布回执`)
  if (!allowed) throw new Error(`未获准使用部署 ${deploymentId}`)
  return deployment
}

async function updateIncident(root, id, mutate) {
  const incident = await loadRecord(root, 'incidents', id)
  const next = mutate({ ...incident })
  if (!next) return incident
  next.updatedAt = new Date().toISOString()
  await saveRecord(root, 'incidents', id, next)
  return next
}

async function recordDeployment(root, id, channel, release, custodian = null) {
  releaseId(id)
  releaseId(channel)
  if (custodian) releaseId(custodian)
  const { version } = await verify(release)
  const manifest = await readManifest(release)
  return putRecord(root, 'deployments', id, {
    id, channel, version, release, entries: manifest.entries, custodian,
    artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256])),
    recordedAt: new Date().toISOString(),
  })
}

function sameDigest(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase()
}

async function deploymentForArtifact(root, deploymentId, artifact, digest) {
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error(`部署 ${deploymentId} 没有此公开文件`)
  if (!sameDigest(deployment.artifactDigests[artifact], digest)) throw new Error(`部署 ${deploymentId} 的公开脚本摘要与本次查找不符`)
  return deployment
}

async function accessFor(root, operator, deploymentId) {
  return (await deploymentAccess(root, operator, deploymentId)).allowed
}

async function recordIncident(root, id, deploymentId, artifact, lineText, columnText) {
  releaseId(id)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const position = parsePosition(lineText, columnText)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  return putRecord(root, 'incidents', id, {
    id, deploymentId, artifact, ...position, digest: deployment.artifactDigests[artifact],
    recordedAt: new Date().toISOString(),
  })
}

async function reportUnplaced(root, id, flags) {
  releaseId(id)
  const operator = operatorOf(flags)
  const artifact = publicArtifact(flags.artifact)
  const channel = flags.channel ? releaseId(flags.channel) : null
  if (!channel) throw new Error('从值班搜索台登记故障需要 --channel <部署渠道>')
  const position = flags.line === undefined && flags.column === undefined
    ? {}
    : parsePosition(flags.line, flags.column)
  let search = null
  if (flags.search) {
    search = await loadRecord(root, 'searches', flags.search)
    if (search.artifact !== artifact) throw new Error('该次查找针对的不是这张故障单的公开脚本')
    if (channel && search.channel && search.channel !== channel) throw new Error('该次查找记录的不是这个部署渠道')
  }
  const digest = search ? search.digest : flags.digest
  if (digest && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  return putRecord(root, 'incidents', id, {
    id, flow: 'search', deploymentId: null, artifact, ...position, digest: digest ?? null, channel,
    status: '待定', assignee: null, searches: flags.search ? [flags.search] : [], assignments: [],
    tentatives: [], pendingFacts: [], createdBy: operator,
    recordedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
}

async function locateAndSave(root, searchId, artifactPath, resolvedDigest, channel, catalog, operator) {
  const located = await locate(catalog, artifactPath, resolvedDigest)
  const search = await loadRecordIfAny(root, 'searches', searchId)
  if (search) throw new Error(`查找 ${searchId} 已保存，不能覆盖`)
  const matches = []
  for (const match of located.matches) {
    const deployments = []
    for (const deploymentId of await listRecordIds(root, 'deployments')) {
      const deployment = await loadRecord(root, 'deployments', deploymentId)
      if (resolve(deployment.release) !== resolve(join(catalog, match.directory))) continue
      if (!Object.hasOwn(deployment.artifactDigests, artifactPath) ||
          !sameDigest(deployment.artifactDigests[artifactPath], resolvedDigest)) continue
      deployments.push({
        id: deployment.id, channel: deployment.channel, version: deployment.version,
        custodian: deployment.custodian ?? null, inChannel: channel ? deployment.channel === channel : null,
      })
    }
    matches.push({ ...match, deployments })
  }
  return putRecord(root, 'searches', searchId, {
    id: searchId, artifact: artifactPath, digest: resolvedDigest, channel,
    catalog, matches, matchedVersions: matches.map((match) => match.version),
    channelDeployments: matches.flatMap((match) => match.deployments).filter((item) => item.inChannel).map((item) => item.id),
    createdBy: operator, createdAt: new Date().toISOString(),
  })
}

async function searchRelease(root, searchId, artifact, digestText, flags) {
  releaseId(searchId)
  const operator = operatorOf(flags)
  const artifactPath = publicArtifact(artifact)
  const digest = (digestText ?? flags.digest ?? '').toLowerCase()
  if (digest && flags.file) throw new Error('摘要与文件只能选一种来源')
  const resolvedDigest = digest || (flags.file ? sha256(await readFile(resolve(flags.file))) : '')
  if (!/^[a-f0-9]{64}$/.test(resolvedDigest)) throw new Error('发布文件摘要无效')
  const channel = flags.channel ? releaseId(flags.channel) : null
  const catalog = flags.catalog ? resolve(flags.catalog) : dirname(resolve(root))
  return locateAndSave(root, searchId, artifactPath, resolvedDigest, channel, catalog, operator)
}

async function showSearch(root, searchId, flags) {
  const search = await loadRecord(root, 'searches', searchId)
  const incidents = []
  for (const incidentId of await listRecordIds(root, 'incidents')) {
    const incident = await loadRecord(root, 'incidents', incidentId)
    if ((incident.searches ?? []).includes(searchId)) {
      incidents.push({ id: incident.id, status: incident.status ?? '待定', assignee: incident.assignee ?? null, artifact: incident.artifact })
    }
  }
  const result = { search, incidents }
  if (flags.as) {
    const operator = releaseId(flags.as)
    result.access = []
    for (const match of search.matches ?? []) {
      for (const deployment of match.deployments ?? []) {
        result.access.push({ deploymentId: deployment.id, allowed: await accessFor(root, operator, deployment.id) })
      }
    }
  }
  return result
}

async function assignIncident(root, id, flags) {
  const operator = operatorOf(flags)
  if (!flags.to) throw new Error('转办需要 --to <接班人>')
  const assignee = releaseId(flags.to)
  const incident = await updateIncident(root, id, (record) => {
    if (record.status === '已定位') throw new Error('故障已经办结，不能再转办')
    if (flags.search && !(record.searches ?? []).includes(flags.search)) {
      throw new Error('该次查找不属于这张故障单')
    }
    record.assignee = assignee
    record.assignments = [...(record.assignments ?? []), {
      from: operator, to: assignee, search: flags.search ?? record.searches?.[0] ?? null,
      at: new Date().toISOString(),
    }]
    return record
  })
  return { incidentId: incident.id, assignee: incident.assignee, assignments: incident.assignments }
}

async function grantOperator(root, operatorText, flags) {
  const operator = releaseId(operatorText)
  if (!flags.deployment) throw new Error('授权需要 --deployment <部署回执编号>')
  return grantClearance(root, operator, flags.deployment)
}

async function readJsonFile(path, label) {
  const bytes = await readFile(resolve(path))
  if (bytes.length > 16384) throw new Error(`${label}文件超过 16 KiB`)
  let parsed
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件`)
  }
  return parsed
}

async function bindReceipt(root, id, flags) {
  const operator = operatorOf(flags)
  if (!flags.receipt) throw new Error('补证需要 --receipt <发布回执文件>')
  const receipt = await readJsonFile(flags.receipt, '发布回执')
  const proof = flags.proof ? await readJsonFile(flags.proof, '现场交接证明') : null
  const incident = await loadRecord(root, 'incidents', id)
  if (!incident.digest) throw new Error('故障单还没有登记公开脚本摘要，无法核对回执')
  if (incident.status === '已定位') throw new Error('故障已经办结')
  const artifact = incident.artifact
  if (!receipt || !releaseId(receipt.id ?? '')) throw new Error('发布回执缺少编号')
  const deployment = await loadRecordIfAny(root, 'deployments', receipt.id)
  if (!deployment) throw new Error(`值班档案里没有编号为 ${receipt.id} 的发布回执`)
  if (!sameDigest(deployment.artifactDigests[artifact], incident.digest)) {
    throw new Error('该发布回执的公开脚本摘要与故障单不符')
  }
  if (receipt.artifactDigests && !sameDigest(receipt.artifactDigests[artifact], incident.digest)) {
    throw new Error('回执文件记录的公开脚本摘要与故障单不符')
  }
  let proven = false
  if (proof) {
    if (proof.format !== 'field-handover') throw new Error('现场交接证明格式无效')
    if (proof.deploymentId !== deployment.id) throw new Error('现场交接证明指向的不是这份回执')
    if (proof.artifact !== artifact || !sameDigest(proof.digest, incident.digest)) {
      throw new Error('现场交接证明与故障单的公开脚本不符')
    }
    if (deployment.channel !== proof.channel) throw new Error('现场交接证明的渠道与发布回执不符')
    if (!proof.custodian || proof.custodian !== deployment.custodian) {
      throw new Error('现场交接证明的持有人不是这份部署的发布经办')
    }
    if (incident.assignee && incident.assignee !== operator) {
      throw new Error(`该故障已转给 ${incident.assignee} 办理`)
    }
    if (!(await accessFor(root, operator, deployment.id))) throw new Error(`未获准使用部署 ${deployment.id}`)
    proven = true
  }
  const updated = await updateIncident(root, id, (record) => {
    if (proven) {
      record.deploymentId = deployment.id
      const kept = (record.pendingFacts ?? []).filter((fact) => fact !== '缺少现场交接证明')
      record.pendingFacts = kept.length ? kept : ['等待现场回执确认定位']
      record.proof = {
        format: proof.format, deploymentId: proof.deploymentId, artifact: proof.artifact,
        digest: proof.digest.toLowerCase(), channel: proof.channel, custodian: proof.custodian,
      }
    } else {
      record.deploymentId = null
      record.pendingFacts = [...new Set([...(record.pendingFacts ?? []), '缺少现场交接证明'])]
    }
    record.evidence = [...(record.evidence ?? []), {
      deploymentId: deployment.id, channel: deployment.channel, proven,
      receipt: receipt.id, by: operator, at: new Date().toISOString(),
    }]
    return record
  })
  return {
    incidentId: updated.id, status: updated.status, deploymentId: updated.deploymentId,
    proven, pendingFacts: updated.pendingFacts,
  }
}

async function tentativeLocate(root, id, flags) {
  const operator = operatorOf(flags)
  if (!flags.deployment) throw new Error('候选定位需要 --deployment <部署回执编号>')
  const incident = await loadRecord(root, 'incidents', id)
  if (incident.status === '已定位') throw new Error('故障已经办结，不能再做候选定位')
  if (!incident.digest) throw new Error('故障单还没有登记公开脚本摘要')
  const deployment = await deploymentForArtifact(root, flags.deployment, incident.artifact, incident.digest)
  if (!(await accessFor(root, operator, deployment.id))) throw new Error(`未获准使用部署 ${deployment.id}`)
  if (incident.deploymentId && incident.deploymentId !== deployment.id) {
    throw new Error(`故障单已按部署 ${incident.deploymentId} 补齐凭据，不能再用部署 ${deployment.id} 定位`)
  }
  if (incident.line === undefined || incident.column === undefined) {
    throw new Error('故障单还缺少平台行列，候选定位暂不能开展')
  }
  const position = await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
  const result = {
    incidentId: id, kind: '试定位', tentative: true, deploymentId: deployment.id,
    channel: deployment.channel, basis: { deploymentId: deployment.id, artifact: incident.artifact, digest: incident.digest },
    ...position, by: operator, at: new Date().toISOString(),
  }
  const updated = await updateIncident(root, id, (record) => {
    const existing = (record.tentatives ?? []).find(
      (item) => item.deploymentId === deployment.id && item.by === operator,
    )
    if (existing) {
      const { at, ...comparable } = existing
      const { at: _ignored, ...next } = result
      if (JSON.stringify(comparable) !== JSON.stringify(next)) throw new Error('本次候选定位与已保存的试定位不符')
      return null
    }
    record.tentatives = [...(record.tentatives ?? []), { ...result }]
    record.pendingFacts = [...new Set([...(record.pendingFacts ?? []), '等待现场回执确认部署'])].filter(
      (fact) => fact !== '故障已定位',
    )
    return record
  })
  return { ...result, status: (await loadRecord(root, 'incidents', id)).status, pendingFacts: updated?.pendingFacts ?? [] }
}

async function resolveIncident(root, id, flags = {}) {
  const incident = await loadRecord(root, 'incidents', id)
  const operator = flags.as ? releaseId(flags.as) : null
  if (incident.flow === 'search') {
    if (!operator) throw new Error('办理这类故障需要 --as <经办人>')
    if (incident.status === '已定位') {
      const done = incident.final?.deploymentId && (await accessFor(root, operator, incident.final.deploymentId))
      if (!done) throw new Error('已有正式定位，但不在你的部署权限内')
      const previous = await loadRecordIfAny(root, 'resolved', id)
      if (previous) return previous
    }
    if (!incident.deploymentId) {
      const pending = (incident.pendingFacts ?? []).join('、')
      throw new Error(`故障尚待补证，不能正式定位${pending ? `：${pending}` : ''}`)
    }
    if (incident.assignee && incident.assignee !== operator) {
      throw new Error(`该故障已转给 ${incident.assignee} 办理`)
    }
    if (!(await accessFor(root, operator, incident.deploymentId))) {
      throw new Error(`未获准使用部署 ${incident.deploymentId}`)
    }
  }
  const deployment = await loadRecord(root, 'deployments', incident.deploymentId)
  const manifest = await readManifest(deployment.release)
  if (manifest.version !== deployment.version || !Object.hasOwn(manifest.artifacts, incident.artifact) ||
      manifest.artifacts[incident.artifact].sha256 !== incident.digest) {
    throw new Error('当前档案与故障单保存的发布凭据不符')
  }
  const position = await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
  const result = { incidentId: id, deploymentId: deployment.id, channel: deployment.channel, ...position }
  try {
    const saved = await putRecord(root, 'resolved', id, result)
    if (incident.flow === 'search') {
      await updateIncident(root, id, (record) => {
        record.status = '已定位'
        record.final = { ...saved, basis: { deploymentId: deployment.id, artifact: incident.artifact, digest: incident.digest } }
        record.pendingFacts = []
        return record
      })
    }
    return saved
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const previous = await loadRecord(root, 'resolved', id)
    if (JSON.stringify(previous) !== JSON.stringify(result)) throw new Error('本次定位与已完成的故障记录不符')
    return previous
  }
}

async function incidentDetail(root, id, flags) {
  const operator = operatorOf(flags)
  const incident = await loadRecord(root, 'incidents', id)
  const readable = async (deploymentId) => Boolean(deploymentId) && accessFor(root, operator, deploymentId)
  const result = {
    id: incident.id, artifact: incident.artifact, line: incident.line ?? null, column: incident.column ?? null,
    channel: incident.channel ?? null, status: incident.status ?? (incident.deploymentId ? '已定位' : '待定'),
    assignee: incident.assignee ?? null, pendingFacts: [...(incident.pendingFacts ?? [])],
  }
  if (incident.flow !== 'search') {
    result.deploymentId = incident.deploymentId
    result.digest = incident.digest
    return result
  }
  const canSeeBound = await readable(incident.deploymentId)
  result.deploymentId = canSeeBound ? incident.deploymentId : null
  result.digest = incident.digest
  const tentatives = []
  for (const item of incident.tentatives ?? []) {
    if (await readable(item.deploymentId)) {
      const { by, ...rest } = item
      tentatives.push({ ...rest, mine: by === operator })
    }
  }
  result.tentatives = tentatives
  result.final = await readable(incident.final?.deploymentId) ? incident.final : null
  if (incident.final && !result.final) result.pendingFacts = [...new Set([...result.pendingFacts, '已有正式定位，但不在你的部署权限内'])]
  if (!result.final && result.pendingFacts.length === 0) result.pendingFacts = ['等待现场回执确认部署']
  result.searches = []
  for (const searchId of incident.searches ?? []) {
    const search = await loadRecordIfAny(root, 'searches', searchId)
    if (!search) continue
    const matches = []
    for (const match of search.matches ?? []) {
      const deployments = []
      for (const deployment of match.deployments ?? []) {
        if (await readable(deployment.id)) deployments.push(deployment)
      }
      if (deployments.length) matches.push({ ...match, deployments })
    }
    result.searches.push({
      id: search.id, artifact: search.artifact, digest: search.digest, channel: search.channel,
      matchedVersions: [...new Set(matches.map((match) => match.version))], matches,
    })
  }
  return result
}

const usage = '用法：release-set.mjs pack <编号> <构建目录> <交接目录> | verify <交接目录> | sources <交接目录> <公开脚本> | trace <交接目录> <公开脚本> <行> <列> | compare <上一版交接目录> <候选交接目录> | locate <交接目录的上级目录> <公开文件> <SHA-256> | deploy <值班档案目录> <发布回执编号> <部署渠道> <交接目录> [--custodian <发布经办>] | report <值班档案目录> <故障号> <发布回执编号> <公开脚本> <行> <列> | search <值班档案目录> <查找编号> <公开脚本> [摘要] --as <值班员> [--channel <渠道>] [--catalog <目录>] | search-view <值班档案目录> <查找编号> [--as <值班员>] | incident-report <值班档案目录> <故障号> --as <值班员> --channel <渠道> --artifact <公开脚本> [--digest <摘要> | --search <查找编号>] [--line <行> --column <列>] | incident-bind <值班档案目录> <故障号> --as <经办人> --receipt <回执文件> [--proof <现场交接证明>] | incident-assign <值班档案目录> <故障号> --as <值班员> --to <接班人> [--search <查找编号>] | grant <值班档案目录> <经办人> --deployment <部署回执编号> | tentative <值班档案目录> <故障号> --as <值班员> --deployment <部署回执编号> | incident <值班档案目录> <故障号> --as <经办人> | resolve <值班档案目录> <故障号> [--as <经办人>]'

const [action, ...args] = process.argv.slice(2)
try {
  let result
  const { positional, flags } = splitArgs(args)
  if (action === 'pack' && positional.length === 3) result = await pack(positional[0], resolve(positional[1]), resolve(positional[2]))
  else if (action === 'verify' && positional.length === 1) result = await verify(resolve(positional[0]))
  else if (action === 'sources' && positional.length === 2) result = await sources(resolve(positional[0]), positional[1])
  else if (action === 'trace' && positional.length === 4) result = await trace(resolve(positional[0]), positional[1], positional[2], positional[3])
  else if (action === 'compare' && positional.length === 2) result = await compare(resolve(positional[0]), resolve(positional[1]))
  else if (action === 'locate' && positional.length === 3) result = await locate(resolve(positional[0]), positional[1], positional[2])
  else if (action === 'deploy' && positional.length === 4) result = await recordDeployment(resolve(positional[0]), positional[1], positional[2], resolve(positional[3]), flags.custodian ?? null)
  else if (action === 'report' && positional.length === 6) result = await recordIncident(resolve(positional[0]), positional[1], positional[2], positional[3], positional[4], positional[5])
  else if (action === 'search' && positional.length >= 3 && positional.length <= 4) result = await searchRelease(resolve(positional[0]), positional[1], positional[2], positional[3], flags)
  else if (action === 'search-view' && positional.length === 2) result = await showSearch(resolve(positional[0]), positional[1], flags)
  else if (action === 'incident-report' && positional.length === 2) result = await reportUnplaced(resolve(positional[0]), positional[1], flags)
  else if (action === 'incident-bind' && positional.length === 2) result = await bindReceipt(resolve(positional[0]), positional[1], flags)
  else if (action === 'incident-assign' && positional.length === 2) result = await assignIncident(resolve(positional[0]), positional[1], flags)
  else if (action === 'grant' && positional.length === 2) result = await grantOperator(resolve(positional[0]), positional[1], flags)
  else if (action === 'tentative' && positional.length === 2) result = await tentativeLocate(resolve(positional[0]), positional[1], flags)
  else if (action === 'incident' && positional.length === 2) result = await incidentDetail(resolve(positional[0]), positional[1], flags)
  else if (action === 'resolve' && positional.length === 2) result = await resolveIncident(resolve(positional[0]), positional[1], flags)
  else throw new Error(usage)
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
