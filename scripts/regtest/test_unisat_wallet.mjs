import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectMainnet, mainnet } from '../../src/unisat-wallet.ts'
import { adaptOkxBitcoin } from '../../src/okx-wallet.ts'

function wallet(initial, refuseSwitch = false) {
  let chain = initial
  const calls = []
  return {
    calls,
    async requestAccounts() { calls.push('authorize'); return [chain === mainnet ? 'bc1first' : 'tb1first'] },
    async getAccounts() { calls.push('account'); return [chain === mainnet ? 'bc1first' : 'tb1first'] },
    async getChain() { return { enum: chain } },
    async switchChain(target) {
      calls.push(target)
      if (!refuseSwitch) chain = target
      return { enum: chain }
    },
  }
}

test('mainnet authorization reads the account without a network switch', async () => {
  const provider = wallet(mainnet)
  assert.equal(await connectMainnet(provider), 'bc1first')
  assert.deepEqual(provider.calls, ['authorize', 'account'])
})

test('the address is read again after switching from testnet, and a failed switch is rejected', async () => {
  const provider = wallet('BITCOIN_TESTNET4')
  assert.equal(await connectMainnet(provider), 'bc1first')
  assert.deepEqual(provider.calls, ['authorize', mainnet, 'account'])
  await assert.rejects(connectMainnet(wallet('BITCOIN_TESTNET4', true)), /主网/)
})

test('OKX mainnet authorizes and uses sats, feeRate and raw transaction string', async () => {
  const address = 'bc1pwqye6x35g2n6xpwalywhpsvsu39k3l6086cvdgqazlw9mz2meansz9knaq'
  const calls = []
  const provider = {
    async requestAccounts() { calls.push('authorize'); return [address] },
    async getNetwork() { return 'livenet' },
    async getAccounts() { return [address] },
    async sendBitcoin(...args) { calls.push(args); return 'a'.repeat(64) },
    async pushTx(raw) { calls.push(raw); return 'b'.repeat(64) },
  }
  const okx = adaptOkxBitcoin(provider)
  assert.equal(await connectMainnet(okx), address)
  assert.equal(await okx.sendBitcoin(address, 5150, { feeRate: 0.5 }), 'a'.repeat(64))
  assert.equal(await okx.pushTx({ rawtx: '02000000' }), 'b'.repeat(64))
  assert.deepEqual(calls, ['authorize', [address, 5150, { feeRate: 0.5 }], '02000000'])

  provider.getNetwork = async () => 'testnet'
  await assert.rejects(connectMainnet(okx), /OKX.*主网/)
  provider.getNetwork = async () => 'livenet'
  provider.getAccounts = async () => ['tb1qrn7tvhdf6wnh790384ahj56u0xaa0kqgautnnz']
  await assert.rejects(connectMainnet(okx), /OKX.*主网/)
})
