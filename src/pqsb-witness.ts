import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { OP, ScriptNum } from '@scure/btc-signer'
import type { Transaction } from '@scure/btc-signer'
import { equalBytes, hash160 } from '@scure/btc-signer/utils.js'
import { prepareTagSelections } from './browser-solver/tags.ts'
import type { TagWitnessPolicy } from './browser-solver/tags.ts'

export type { TagWitnessPolicy } from './browser-solver/tags.ts'

const scriptNum = ScriptNum(4, true)

// Execute only the opcodes emitted by the PQSB script builders. The caller has
// already matched the witness script against the verified vault.
export function verifyPqsbWitness(tx: Transaction, script: Uint8Array, args: Uint8Array[], amount: bigint, policy?: TagWitnessPolicy) {
  const invalid = () => new Error('解锁交易的 PQSB 见证未通过签名或脚本校验。')
  if (args.some((item) => item.length > 520)) throw invalid()
  const stack = args.slice()
  const pop = () => {
    const item = stack.pop()
    if (!item) throw invalid()
    return item
  }
  const popNum = () => {
    try { return scriptNum.decode(pop()) } catch { throw invalid() }
  }
  let scriptCode = script
  let digest: Uint8Array | undefined
  for (let pc = 0; pc < script.length;) {
    const op = script[pc++]!
    if (op <= 75) {
      if (pc + op > script.length) throw invalid()
      stack.push(script.subarray(pc, pc + op))
      pc += op
    } else if (op >= OP.OP_1 && op <= OP.OP_16) {
      stack.push(Uint8Array.of(op - OP.OP_1 + 1))
    } else if (op === OP.PICK || op === OP.ROLL) {
      const depth = Number(popNum())
      const at = stack.length - 1 - depth
      if (at < 0 || at >= stack.length) throw invalid()
      stack.push(op === OP.ROLL ? stack.splice(at, 1)[0]! : stack[at]!)
    } else if (op === OP.OVER || op === OP.SIZE) {
      const item = stack.at(op === OP.OVER ? -2 : -1)
      if (!item) throw invalid()
      stack.push(op === OP.OVER ? item : scriptNum.encode(BigInt(item.length)))
    } else if (op === OP.DROP || op === OP['2DROP']) {
      pop()
      if (op === OP['2DROP']) pop()
    } else if (op === OP['2DUP'] || op === OP['3DUP']) {
      const count = op === OP['2DUP'] ? 2 : 3
      if (stack.length < count) throw invalid()
      stack.push(...stack.slice(-count))
    } else if (op === OP.ADD || op === OP.SUB) {
      const right = popNum(), left = popNum()
      stack.push(scriptNum.encode(op === OP.ADD ? left + right : left - right))
    } else if (op === OP.ABS) {
      const n = popNum()
      stack.push(scriptNum.encode(n < 0n ? -n : n))
    } else if (op === OP.HASH160 || op === OP.RIPEMD160) {
      stack.push(op === OP.HASH160 ? hash160(pop()) : ripemd160(pop()))
    } else if (op === OP.EQUALVERIFY) {
      if (!equalBytes(pop(), pop())) throw invalid()
    } else if (op === OP.CODESEPARATOR) {
      scriptCode = script.subarray(pc)
      digest = undefined
    } else if (op === OP.CHECKSIG || op === OP.CHECKSIGVERIFY) {
      const key = pop()
      const sig = pop()
      if (key.length !== 33 || sig.at(-1) !== 1) throw invalid()
      digest ??= tx.preimageWitnessV0(0, scriptCode, 1, amount)
      if (!secp256k1.verify(sig.subarray(0, -1), digest, key, { format: 'der', prehash: false, lowS: true })) throw invalid()
      if (op === OP.CHECKSIG) stack.push(Uint8Array.of(1))
    } else {
      throw invalid()
    }
  }
  if (stack.length !== 1 || !equalBytes(pop(), Uint8Array.of(1))) throw invalid()
  if (policy) {
    const selections = prepareTagSelections(policy)
    const numbers = Array.from({ length: selections.count }, (_, i) => {
      try { return Number(scriptNum.decode(args[args.length - 1 - i * 5]!)) } catch { throw invalid() }
    })
    if (!selections.verify(numbers)) throw new Error('解锁交易的 Tags 见证超出金库允许的排列数。')
  }
}
