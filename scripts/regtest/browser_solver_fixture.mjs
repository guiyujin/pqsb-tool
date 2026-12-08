import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, preview } from 'vite'
import vue from '@vitejs/plugin-vue'
import { Address } from '@scure/btc-signer'
import { hash160, pubECDSA } from '@scure/btc-signer/utils.js'
import { hex } from '@scure/base'
import {
  generatePqsbPinsVault, generatePqsbTagsVault, PQSB_TAGS_LEVELS, btcNetworkFor, verifyVaultJson, boundsForD,
  buildP2wshPinsScript, encodeDerSig, pqsbSpendVsize,
} from '../../src/pqsb-vault.ts'
import { createUnlockPlan } from '../../src/vault-unlock.ts'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const file = process.argv[2]
const fixture = file ? JSON.parse(await readFile(file, 'utf8')) : undefined
// Both address formats encode the same script; the transaction only carries the script.
const network = fixture ? process.env.PQSB_BROWSER_TEST_NETWORK || 'main' : 'test'
const lan = process.env.PQSB_BROWSER_TEST_LAN
if (lan && (!fixture || network !== 'test' || new URL(lan).protocol !== 'http:')) {
  throw new Error('The HTTP LAN fixture must use a disposable Testnet4 vault')
}
const vault = fixture ? verifyVaultJson({ ...fixture.vault, network }) : generatePqsbPinsVault('test', 80)
const recipient = Address(btcNetworkFor(network)).encode(fixture
  ? Address(btcNetworkFor('regtest')).decode(fixture.recipient)
  : { type: 'wpkh', hash: new Uint8Array(20).fill(3) })
const fee = fixture?.feeRate ? fixture.feeRate * pqsbSpendVsize(vault.vault) : fixture?.fee || 2200
const plan = createUnlockPlan(vault, fixture?.utxo || {
  txid: '1f'.repeat(32), vout: 0, value: 10_000, status: { confirmed: true },
}, recipient, fee)
const vite = fixture
  ? await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  : await createServer({
    configFile: false, plugins: [vue()],
    optimizeDeps: { noDiscovery: true, include: ['@scure/base', '@scure/btc-signer', '@scure/btc-signer/utils.js'] },
    server: { host: '127.0.0.1', port: 0, watch: null, ws: false },
  })
if (!fixture) {
  vite.middlewares.use('/test-browser-solver', (_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><title>PQSB browser signer regtest</title>')
  })
  await vite.listen()
}
let chrome
try {
  chrome = await chromium.launch({
    channel: 'chrome',
    args: [
      ...(process.env.WEBGPU_HEADLESS_FLAG ? ['--enable-unsafe-webgpu'] : []),
      ...(lan ? [`--unsafely-treat-insecure-origin-as-secure=${new URL(lan).origin}`] : []),
    ],
    headless: !process.env.SHOW_CHROME,
  })
  const context = await chrome.newContext()
  const page = await context.newPage()
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
  if (fixture) {
    const site = lan ? new URL(lan).origin : process.env.PQSB_BROWSER_TEST_LOCAL ? origin : 'https://pqsb.test'
    const api = network === 'main' ? '/api/' : '/testnet4/api/'
    let posts = 0
    let outputs = []
    let pastSpends = 0
    let fundingAvailable = true
    let pendingStats
    const tx = { txid: plan.txid, vin: [], vout: [{ scriptpubkey_address: vault.address }] }
    await page.context().route('**/*', async (route) => {
      const { origin: target, pathname } = new URL(route.request().url())
      if (route.request().method() === 'POST') { posts++; return route.abort() }
      if (target === site) {
        if (site === origin || lan) return route.continue()
        const response = await route.fetch({ url: origin + pathname })
        return route.fulfill({ response })
      }
      if (target !== 'https://mempool.space') return route.abort()
      if (pathname.endsWith('/fees/recommended')) return route.fulfill({ json: { halfHourFee: 11 } })
      assert.ok(pathname.startsWith(api))
      if (pathname.endsWith(`/${vault.address}/utxo`)) return route.fulfill({ json: outputs })
      if (pathname.endsWith(`/address/${vault.address}`)) {
        await pendingStats
        return route.fulfill({ json: { chain_stats: { spent_txo_count: pastSpends }, mempool_stats: { spent_txo_count: 0 } } })
      }
      if (pathname.endsWith(`/${vault.address}/txs`)) return route.fulfill({ json: [tx] })
      if (pathname.endsWith(`/${plan.txid}/hex`)) return fundingAvailable ? route.fulfill({ body: fixture.funding }) : route.abort()
      if (pathname.endsWith(`/${plan.txid}`)) return route.fulfill({ json: tx })
      return route.abort()
    })
    await page.addInitScript(() => {
      localStorage.setItem('pqsb.disclaimerAccepted.v1', '1')
    })
    // Serve locally built files under an intercepted HTTPS origin, with no public requests.
    await page.goto(site)
    assert.equal(await page.evaluate(() => window.isSecureContext), true)
    await page.getByRole('button', { name: '金库管理 / 解锁' }).click()
    const importFile = page.locator('.vault-sidebar input[type="file"]')
    // Keep the external file's shape and secrets; only map the regtest address encoding for the web UI.
    await importFile.setInputFiles({
      name: 'lock.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...fixture.vault, network })),
    })
    await page.locator('.vault-card-item').getByText('暂无铭文').waitFor()
    outputs = [fixture.utxo]
    await page.getByRole('button', { name: '刷新链上状态' }).click()
    await page.locator('#unlock-recipient').fill(recipient)
    await page.locator('#unlock-fee').fill(String(plan.fee))
    await page.getByRole('button', { name: '1. 校验金库余额' }).click()
    const sign = page.getByRole('button', { name: '2. 在浏览器签名' })
    outputs = [fixture.utxo, { ...fixture.utxo, txid: 'ab'.repeat(32) }]
    await sign.click()
    await page.getByText('该金库须恰好有一笔匹配的未花费余额。', { exact: false }).waitFor()
    outputs = [fixture.utxo]
    pastSpends = 1
    await sign.click()
    await page.getByText('该金库地址已有花费记录', { exact: false }).waitFor()
    pastSpends = 0
    const observer = await page.context().newPage()
    await observer.goto(site)
    await observer.getByRole('button', { name: '金库管理 / 解锁' }).click()
    await observer.locator('#unlock-recipient').fill(recipient)
    await observer.getByRole('button', { name: '1. 校验金库余额' }).click()
    await observer.getByRole('button', { name: '2. 在浏览器签名' }).waitFor()
    let releaseStats
    pendingStats = new Promise((resolve) => { releaseStats = resolve })
    await sign.click()
    const solverStatus = page.getByText('浏览器正在求解…', { exact: true })
    const stop = page.getByRole('button', { name: '停止求解' })
    const originalViewport = page.viewportSize()
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await stop.waitFor()
      const [statusBox, stopBox] = await Promise.all([solverStatus.boundingBox(), stop.boundingBox()])
      assert.ok(statusBox && stopBox && stopBox.x >= statusBox.x + statusBox.width && stopBox.x + stopBox.width <= width)
      assert.equal(await page.getByText('求解时间会波动。').count(), 0)
    }
    await page.setViewportSize(originalViewport)
    await stop.click()
    releaseStats()
    pendingStats = undefined
    await sign.waitFor()
    await sign.click()
    assert.equal(await page.getByRole('button', { name: '2. 在本机签名' }).count(), 0)
    assert.equal(await page.getByText('备用方式：导入签名或手动求解').count(), 0)
    const broadcast = page.getByRole('button', { name: '3. 确认并广播解锁交易' })
    const unlockError = page.locator('.unlock-panel .alert.error')
    await broadcast.or(unlockError).first().waitFor({ timeout: 800_000 })
    if (await unlockError.isVisible()) throw new Error(await unlockError.innerText())
    const signed = () => page.evaluate(() => JSON.parse(localStorage.getItem('pqsb.quantumVaults.v1'))[0].vault)
    const { spend_hex: raw, spent_by: id } = await signed()
    assert.match(raw, /^[0-9a-f]+$/)
    assert.match(id, /^[0-9a-f]{64}$/)
    await observer.getByRole('button', { name: '核验已有签名' }).waitFor()
    assert.equal(await observer.getByRole('button', { name: '2. 在浏览器签名' }).count(), 0)
    await page.reload()
    await page.getByRole('button', { name: '金库管理 / 解锁' }).click()
    await page.getByRole('button', { name: '核验已有签名' }).click()
    await page.getByRole('button', { name: '3. 确认并广播解锁交易' }).waitFor()
    assert.equal((await signed()).spend_hex, raw)

    await observer.evaluate(({ address, unsigned }) => {
      const list = JSON.parse(localStorage.getItem('pqsb.quantumVaults.v1'))
      list[0].vault = unsigned
      localStorage.setItem('pqsb.quantumVaults.v1', JSON.stringify(list))
      localStorage.setItem(`pqsb.signedVault.v1.${address}`, '{broken')
    }, { address: vault.address, unsigned: vault.vault })
    await page.reload()
    await page.getByRole('button', { name: '金库管理 / 解锁' }).click()
    await page.getByText('签名记录损坏或冲突', { exact: true }).waitFor()
    await page.getByRole('button', { name: '导出 lock.json' }).waitFor()
    await page.getByRole('button', { name: '移除记录' }).click()
    assert.equal(await page.evaluate((address) => localStorage.getItem(`pqsb.signedVault.v1.${address}`), vault.address), '{broken')
    fundingAvailable = false
    const backup = {
      name: 'signed-lock.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...vault.vault, spent_by: id, spend_hex: raw })),
    }
    await importFile.setInputFiles(backup)
    await page.getByText('已恢复签出标记', { exact: false }).waitFor()
    assert.equal((await signed()).spent_by, id)
    assert.equal((await signed()).spend_hex, undefined)
    assert.equal(await page.getByRole('button', { name: '2. 在浏览器签名' }).count(), 0)
    fundingAvailable = true
    await importFile.setInputFiles(backup)
    await page.getByRole('button', { name: '核验已有签名' }).waitFor()
    assert.equal((await signed()).spend_hex, raw)
    await observer.close()
    assert.equal(posts, 0, 'Signing and reviewing did not broadcast or use a signing endpoint')
    console.log(fixture.feeRate ? JSON.stringify({ hex: raw, fee: plan.fee }) : raw)
  } else {
    const levels = [64, 72, 80, 87, 88, 95].map((level) => ({
      label: String(level), summary: generatePqsbPinsVault('test', level),
    }))
    for (const { level } of Object.values(PQSB_TAGS_LEVELS)) {
      levels.push({ label: `tags-${level}`, summary: generatePqsbTagsVault('test', level) })
    }
    for (const [count, gateCount, offset] of [[14, 1, 61], [13, 2, 62], [17, 1, 63]]) {
      const limit = 55
      const limits = Array(gateCount).fill(limit)
      const r = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n
      const key = '01'.repeat(32)
      const scalars = Array.from({ length: count }, (_, i) => 4n * boundsForD(limit).L * BigInt(i + 1))
      const coms = scalars.map((s) => hash160(encodeDerSig(r, s)))
      const script = buildP2wshPinsScript(coms, pubECDSA(hex.decode(key), true), limits, 0)
      const summary = verifyVaultJson({
        lock: 'p2wsh-pins', network: 'test', key, pins: 0, limits, spent_by: null,
        scalars: scalars.map((s) => s.toString(16).padStart(64, '0')), script: hex.encode(script),
      })
      levels.push({ label: `cross-${offset}`, summary })
    }
    const inputs = levels.map(({ label, summary }) => ({
      label,
      vault: summary.vault,
      plan: createUnlockPlan(summary, {
        txid: plan.txid, vout: plan.vout, value: plan.value, status: { confirmed: true },
      }, recipient, plan.fee),
    }))
    await page.goto(origin + '/test-browser-solver')
    const result = await page.evaluate(async (cases) => {
      const { browserSearch, locktimeStart, sequenceFor } = await import('/src/browser-solver/transaction.ts')
      const { hashTemplate, templateDigest } = await import('/src/browser-solver/sha.ts')
      const { batchSize, openGpu } = await import('/src/browser-solver/gpu.ts')
      const gpu = await openGpu(navigator.gpu)
      try {
        const matches = []
        for (const { label, vault, plan } of cases) {
          const search = browserSearch(vault, plan, sequenceFor(1))
          const [a, b] = search.preimages.slice(0, 2).map(hashTemplate)
          // Include known positives and negatives for each template and key width.
          const table = new Uint32Array(4096)
          const count = 4096
          const keys = new Map()
          for (let i = 0; i < count; ++i) {
            const nonce = locktimeStart + i
            const x = new DataView(templateDigest(a, nonce).buffer).getUint32(0)
            const y = new DataView(templateDigest(b, nonce).buffer).getUint32(0)
            const raw = (2 * (y - x)) >>> 0
            const key = (raw >>> (search.prefixShift || 1)) + 1
            if (i % 271 === 0) {
              let at = Math.imul(key, 0x9e3779b1) >>> 20
              while (table[at] && table[at] !== key) at = (at + 1) & 4095
              table[at] = key
            }
            keys.set(nonce, key)
          }
          const expected = [...keys].filter(([, key]) => table.includes(key)).map(([nonce]) => nonce)
          gpu.configure(a, b, table, search.prefixShift)
          const actual = await gpu.scan(locktimeStart, count)
          matches.push({ label, offset: a[40], expected, actual: actual.sort((x, y) => x - y) })
        }
        const { vault, plan } = cases.find(({ label }) => label === '80')
        const search = browserSearch(vault, plan, sequenceFor(1))
        const [a, b] = search.preimages.slice(0, 2).map(hashTemplate)
        const attempts = 16 * batchSize + 31
        const probes = [0, batchSize - 1, batchSize, 2 * batchSize - 1, 2 * batchSize,
          4 * batchSize, 8 * batchSize, 16 * batchSize - 129, 16 * batchSize - 128, attempts - 1]
          .map((offset) => locktimeStart + offset)
        const table = new Uint32Array(4096)
        for (const nonce of probes) {
          const x = new DataView(templateDigest(a, nonce).buffer).getUint32(0)
          const y = new DataView(templateDigest(b, nonce).buffer).getUint32(0)
          const key = ((2 * (y - x) >>> 0) >>> 1) + 1
          let at = Math.imul(key, 0x9e3779b1) >>> 20
          while (table[at] && table[at] !== key) at = (at + 1) & 4095
          table[at] = key
        }
        gpu.configure(a, b, table)
        const dispatch = GPUComputePassEncoder.prototype.dispatchWorkgroups
        const batches = []
        const workgroups = []
        const hits = []
        GPUComputePassEncoder.prototype.dispatchWorkgroups = function (x, ...rest) {
          workgroups.push(x)
          return dispatch.call(this, x, ...rest)
        }
        const originalNow = performance.now
        const started = originalNow.call(performance)
        try {
          // Exercise the fastest sizing path deterministically on any physical adapter.
          performance.now = () => 0
          await gpu.scanRange(locktimeStart, attempts, (batch, count) => {
            hits.push(...batch)
            batches.push(count)
            return false
          })
        } finally {
          performance.now = originalNow
          GPUComputePassEncoder.prototype.dispatchWorkgroups = dispatch
        }
        const rate = Math.round(1000 * attempts / (performance.now() - started))

        const popErrorScope = GPUDevice.prototype.popErrorScope
        const abandoned = []
        const unhandled = (event) => { abandoned.push(event.reason.message); event.preventDefault() }
        window.addEventListener('unhandledrejection', unhandled)
        try {
          for (const failCurrent of [false, true]) {
            let scope = 0
            GPUDevice.prototype.popErrorScope = function () {
              const batch = ++scope
              const result = popErrorScope.call(this)
              return batch === 2 ? result.then(() => { throw new Error('abandoned validation') }) : result
            }
            try {
              await gpu.scanRange(locktimeStart, batchSize + 1, () => {
                if (failCurrent) throw new Error('current batch failed')
                return true
              })
            } catch (error) {
              if (!failCurrent || error.message !== 'current batch failed') throw error
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        } finally {
          GPUDevice.prototype.popErrorScope = popErrorScope
          window.removeEventListener('unhandledrejection', unhandled)
        }
        let dispatchFailure
        let reported = false
        GPUComputePassEncoder.prototype.dispatchWorkgroups = function (...rest) {
          return dispatch.call(this, 0xffffffff, ...rest.slice(1))
        }
        try {
          await gpu.scanRange(locktimeStart, 1, () => { reported = true; return false })
        } catch (error) {
          dispatchFailure = error.message
        } finally {
          GPUComputePassEncoder.prototype.dispatchWorkgroups = dispatch
        }

        // Identical templates always match key 1. This forces overflow despite a sparse table.
        const overflowTable = new Uint32Array(4096)
        overflowTable[Math.imul(1, 0x9e3779b1) >>> 20] = 1
        gpu.configure(a, a, overflowTable)
        const overflowHits = (await gpu.scan(locktimeStart, 4097)).sort((x, y) => x - y)

        const wide = cases.find(({ label }) => label === '64')
        const wideSearch = browserSearch(wide.vault, wide.plan, sequenceFor(1))
        const [wa, wb] = wideSearch.preimages.slice(0, 2).map(hashTemplate)
        gpu.configure(wa, wb, wideSearch.prefixTable, wideSearch.prefixShift)
        let wideDispatches = 0
        let wideBatches = 0
        GPUComputePassEncoder.prototype.dispatchWorkgroups = function (...args) {
          wideDispatches++
          return dispatch.apply(this, args)
        }
        try {
          await gpu.scanRange(locktimeStart, 300_000, () => { wideBatches++; return false })
        } finally {
          GPUComputePassEncoder.prototype.dispatchWorkgroups = dispatch
        }
        return { matches, attempts, batches, workgroups, abandoned,
          probes, hits, dispatchFailure, reported, overflowHits, wideDispatches, wideBatches,
          rate, start: locktimeStart }
      } finally {
        gpu.close()
      }
    }, inputs)
    for (const { label, offset, expected, actual } of result.matches) {
      if (label.startsWith('cross-')) assert.equal(offset, Number(label.slice(6)))
      assert.deepEqual(actual, expected, `${label}: Chrome WebGPU must match CPU`)
    }
    assert.equal(result.batches.reduce((sum, n) => sum + n, 0), result.attempts)
    assert.ok(Math.max(...result.workgroups) <= 65535, 'dispatch must fit default WebGPU limits')
    assert.ok(Math.max(...result.workgroups) > 32768, 'the fast path must grow the batch')
    assert.equal(new Set(result.hits).size, result.hits.length, 'adjacent batches must not duplicate a nonce')
    for (const nonce of result.probes) assert.ok(result.hits.includes(nonce), `missed batch-boundary nonce ${nonce}`)
    assert.match(result.dispatchFailure, /WebGPU.*4294967295/)
    assert.equal(result.reported, false, 'a rejected GPU batch must not count as scanned')
    assert.deepEqual(result.abandoned, [], 'abandoned lookahead batches must not reject unhandled')
    assert.deepEqual(result.overflowHits, Array.from({ length: 4097 }, (_, i) => result.start + i))
    assert.equal(result.wideDispatches, result.wideBatches, '64-bit batches should fit the hit buffer')
    console.log(JSON.stringify({
      matched: Object.fromEntries(result.matches.map(({ label, actual }) => [label, actual.length])),
      batches: result.batches, attemptsPerSecond: result.rate,
    }))
  }
} finally {
  await chrome?.close()
  await vite.close()
}
