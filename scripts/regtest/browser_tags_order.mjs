import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { hex } from '@scure/base'
import { p2wsh } from '@scure/btc-signer'
import { preview } from 'vite'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const vite = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
let chrome
try {
  chrome = await chromium.launch({ channel: 'chrome', headless: !process.env.SHOW_CHROME })
  const page = await chrome.newPage()
  await page.addInitScript(() => localStorage.setItem('pqsb.disclaimerAccepted.v1', '1'))
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await page.goto(origin)
  await page.getByRole('button', { name: '文本 / JSON' }).click()
  await page.locator('textarea').fill('PQSB Tags default order regression')
  await page.getByRole('button', { name: '生成 PQSB 金库地址与铭刻订单' }).click()
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: /下载 PQSB lock.json/ }).click()
  const vault = JSON.parse(await readFile(await (await pending).path(), 'utf8'))
  assert.equal(vault.lock, 'p2wsh-tags')
  assert.equal(vault.spent_by, null)
  const address = p2wsh({ type: 'wsh', script: hex.decode(vault.script) }).address
  assert.ok(address?.startsWith('bc1q'))
  const shownAddress = page.locator('.addr-val').filter({ hasText: address })
  await shownAddress.waitFor()
  await page.reload()
  await shownAddress.waitFor()
  const restored = await page.evaluate(() => JSON.parse(localStorage.getItem('pqsb.activeOrder.v1')))
  assert.equal(restored.order.vaultAddress, address)
  assert.deepEqual(restored.vault, vault)
  console.log('Default Tags order, lock.json download and reload passed')
} finally {
  await chrome?.close()
  await vite.close()
}
