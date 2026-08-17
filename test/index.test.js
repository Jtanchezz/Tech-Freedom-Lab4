import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  addressToElectrumScripthash,
  assertPublicResults,
  satsToBtc
} from '../index.js'

test('satsToBtc conserva exactamente ocho decimales', () => {
  assert.equal(satsToBtc(50_000n), '0.00050000')
  assert.equal(satsToBtc(100_000_001n), '1.00000001')
  assert.equal(satsToBtc(-1n), '-0.00000001')
})

test('addressToElectrumScripthash acepta Testnet y rechaza Mainnet', () => {
  const testnetAddress = 'tb1qqyqszqgpqyqszqgpqyqszqgpqyqszqgpw0yxjz'
  const scripthash = addressToElectrumScripthash(testnetAddress)

  assert.match(scripthash, /^[0-9a-f]{64}$/)
  assert.throws(
    () => addressToElectrumScripthash('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'),
    /Testnet válida/
  )
})

test('assertPublicResults impide incluir secretos', () => {
  assert.doesNotThrow(() => assertPublicResults({ network: 'Bitcoin Testnet' }, []))
  assert.throws(
    () => assertPublicResults({ mnemonic: 'no debe salir' }, []),
    /campo secreto/
  )
  assert.throws(
    () => assertPublicResults({ note: 'valor-ultrasecreto' }, ['valor-ultrasecreto']),
    /material secreto/
  )
})
