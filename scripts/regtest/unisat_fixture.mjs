import { readFileSync, writeFileSync } from 'node:fs'
import { Address, TEST_NETWORK } from '@scure/btc-signer'
import { buildReveal, createOrder } from '../../src/unisat-inscription.ts'

const regtest = { ...TEST_NETWORK, bech32: 'bcrt' }
const [mode, backup, a, b, c] = process.argv.slice(2)
if (mode === 'prepare') {
  const vault = Address(TEST_NETWORK).encode(Address(regtest).decode(c))
  const order = createOrder(readFileSync(a), b, vault, 2)
  writeFileSync(backup, JSON.stringify(order), { mode: 0o600 })
  const address = Address(regtest).encode(Address(TEST_NETWORK).decode(order.commitAddress))
  console.log(JSON.stringify({ address, amount: order.amount, postage: order.postage }))
} else if (mode === 'reveal') {
  const order = JSON.parse(readFileSync(backup, 'utf8'))
  const commit = readFileSync(b, 'utf8')
  console.log(JSON.stringify(buildReveal(order, a, commit)))
} else {
  process.exitCode = 1
}
