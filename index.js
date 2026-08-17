import { createHash, randomBytes } from 'node:crypto'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import tls from 'node:tls'

import WalletManagerBtc, { ElectrumTls } from '@tetherto/wdk-wallet-btc'
import bip39 from 'bip39'
import { address as bitcoinAddress, networks } from 'bitcoinjs-lib'

const NETWORK = 'testnet'
const NETWORK_LABEL = 'Bitcoin Testnet'
const BIP = 84
const SEND_AMOUNT_SATS = 50_000n
const MAX_TRANSACTION_FEE_SATS = 10_000n
const CONFIRMATION_TARGET_BLOCKS = 12
const MIN_NODE_VERSION = [20, 19, 0]
const TESTNET_GENESIS_HASH = '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943'
const STATE_PATH = resolve('wallet-state.json')
const RESULTS_PATH = resolve('results.json')
const ELECTRUM_TIMEOUT_MS = 12_000

// Endpoints TLS de la lista Testnet mantenida por el proyecto Electrum.
// Cada uno se valida además contra el bloque génesis Testnet antes de usarlo.
const TESTNET_ELECTRUM_ENDPOINTS = [
  { host: 'electrum.blockstream.info', port: 60002, protocol: 'tls' },
  { host: 'blockstream.info', port: 993, protocol: 'tls' },
  { host: 'testnet.aranguren.org', port: 51002, protocol: 'tls' },
  { host: 'testnet.qtornado.com', port: 51002, protocol: 'tls' }
]

function section(title) {
  console.log(`\n${'='.repeat(50)}`)
  console.log(title)
  console.log('='.repeat(50))
}

export function satsToBtc(value) {
  const sats = BigInt(value)
  const sign = sats < 0n ? '-' : ''
  const absolute = sats < 0n ? -sats : sats
  const whole = absolute / 100_000_000n
  const fraction = (absolute % 100_000_000n).toString().padStart(8, '0')
  return `${sign}${whole}.${fraction}`
}

function assertSupportedNode() {
  const current = process.versions.node.split('.').map(Number)
  const supported = current[0] > MIN_NODE_VERSION[0] || (
    current[0] === MIN_NODE_VERSION[0] && (
      current[1] > MIN_NODE_VERSION[1] || (
        current[1] === MIN_NODE_VERSION[1] && current[2] >= MIN_NODE_VERSION[2]
      )
    )
  )

  if (!supported) {
    throw new Error(
      `Node.js ${process.versions.node} no es compatible con esta práctica. ` +
      'Usa Node.js 20.19.0 o superior y vuelve a ejecutar npm start.'
    )
  }
}

function validateState(state) {
  if (!state || state.version !== 1 || state.network !== NETWORK) {
    throw new Error('wallet-state.json no tiene un formato o una red válidos.')
  }

  const originMnemonic = state.wallets?.originMnemonic
  const destinationMnemonic = state.wallets?.destinationMnemonic
  if (!bip39.validateMnemonic(originMnemonic) || !bip39.validateMnemonic(destinationMnemonic)) {
    throw new Error('wallet-state.json no contiene wallets BIP-39 válidas.')
  }
  if (originMnemonic === destinationMnemonic) {
    throw new Error('Las wallets origen y destino no son independientes.')
  }
  if (typeof state.transactionExecuted !== 'boolean') {
    throw new Error('wallet-state.json no contiene el indicador de doble envío esperado.')
  }
}

async function writeJsonAtomic(path, value, mode) {
  const temporaryPath = `${path}.${process.pid}.tmp`
  const json = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(temporaryPath, json, { encoding: 'utf8', mode })
  await chmod(temporaryPath, mode)
  await rename(temporaryPath, path)
  await chmod(path, mode)
}

export async function loadOrCreateWalletState() {
  try {
    const state = JSON.parse(await readFile(STATE_PATH, 'utf8'))
    validateState(state)
    return { state, created: false }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  const originMnemonic = bip39.generateMnemonic(256, randomBytes)
  let destinationMnemonic = bip39.generateMnemonic(256, randomBytes)
  while (destinationMnemonic === originMnemonic) {
    destinationMnemonic = bip39.generateMnemonic(256, randomBytes)
  }

  const state = {
    version: 1,
    network: NETWORK,
    createdAt: new Date().toISOString(),
    wallets: {
      originMnemonic,
      destinationMnemonic
    },
    transactionExecuted: false,
    transactionPending: false,
    txid: null,
    amount: null,
    fee: null,
    timestamp: null
  }

  validateState(state)
  await saveWalletState(state)
  return { state, created: true }
}

async function saveWalletState(state) {
  validateState(state)
  await writeJsonAtomic(STATE_PATH, state, 0o600)
}

function doubleSha256(buffer) {
  return createHash('sha256').update(createHash('sha256').update(buffer).digest()).digest()
}

function electrumTlsRequest(endpoint, method, params, timeoutMs = ELECTRUM_TIMEOUT_MS) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let received = ''
    const requestId = `${Date.now()}-${Math.random()}`
    const socket = tls.connect({
      host: endpoint.host,
      port: endpoint.port,
      servername: endpoint.host,
      rejectUnauthorized: true
    })

    const finish = (error, result) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (error) rejectPromise(error)
      else resolvePromise(result)
    }

    socket.setTimeout(timeoutMs)
    socket.once('secureConnect', () => {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`)
    })
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
      const lines = received.split('\n')
      received = lines.pop() ?? ''

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const response = JSON.parse(line)
          if (`${response.id}` !== requestId) continue
          if (response.error) {
            finish(new Error(`Electrum respondió: ${JSON.stringify(response.error)}`))
          } else {
            finish(null, response.result)
          }
        } catch (error) {
          finish(new Error(`Respuesta Electrum inválida: ${error.message}`))
        }
      }
    })
    socket.once('timeout', () => finish(new Error(`Timeout de ${timeoutMs} ms`)))
    socket.once('error', (error) => finish(error))
    socket.once('end', () => finish(new Error('Electrum cerró la conexión antes de responder.')))
  })
}

async function validateTestnetEndpoint(endpoint) {
  const headerHex = await electrumTlsRequest(endpoint, 'blockchain.block.header', [0])
  if (typeof headerHex !== 'string' || !/^[0-9a-f]{160}$/i.test(headerHex)) {
    throw new Error('El servidor no devolvió una cabecera Bitcoin válida.')
  }

  const genesisHash = Buffer.from(doubleSha256(Buffer.from(headerHex, 'hex')))
    .reverse()
    .toString('hex')

  if (genesisHash !== TESTNET_GENESIS_HASH) {
    throw new Error(`Red rechazada: génesis ${genesisHash}; se esperaba Bitcoin Testnet.`)
  }
}

function withTimeout(promise, timeoutMs, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: timeout de ${timeoutMs} ms.`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function waitForElectrum() {
  const failures = []

  for (const endpoint of TESTNET_ELECTRUM_ENDPOINTS) {
    const label = `${endpoint.host}:${endpoint.port}`
    try {
      await validateTestnetEndpoint(endpoint)
      // Al pasar una instancia ya construida a WalletManagerBtc, la red del
      // transporte no se hereda del manager; debe fijarse aquí también.
      const client = new ElectrumTls({
        host: endpoint.host,
        port: endpoint.port,
        network: 'testnet'
      })
      await withTimeout(client.connect(), ELECTRUM_TIMEOUT_MS, `Conexión WDK con ${label}`)
      return { client, endpoint }
    } catch (error) {
      failures.push(`${label}: ${error.message}`)
    }
  }

  throw new Error(
    'No fue posible conectar con ningún servidor Electrum Testnet verificado.\n' +
    failures.map((failure) => `  - ${failure}`).join('\n')
  )
}

export function createWalletManager(seedPhrase, client) {
  if (NETWORK !== 'testnet' || BIP !== 84) {
    throw new Error('Configuración insegura bloqueada: solo se permite Testnet con BIP-84.')
  }

  return new WalletManagerBtc(seedPhrase, {
    client,
    network: 'testnet',
    bip: 84,
    transactionMaxFee: MAX_TRANSACTION_FEE_SATS
  })
}

export function addressToElectrumScripthash(address) {
  if (typeof address !== 'string' || !address.toLowerCase().startsWith('tb1')) {
    throw new Error(`La dirección ${address || '(vacía)'} no es una dirección Native SegWit Testnet válida.`)
  }

  let outputScript
  try {
    outputScript = bitcoinAddress.toOutputScript(address, networks.testnet)
  } catch {
    throw new Error(`La dirección ${address} no es una dirección Native SegWit Testnet válida.`)
  }

  // Electrum indexa SHA-256(scriptPubKey) con los bytes en orden inverso.
  return Buffer.from(createHash('sha256').update(outputScript).digest())
    .reverse()
    .toString('hex')
}

export async function getUtxos(client, address) {
  addressToElectrumScripthash(address)
  // En @tetherto/wdk-wallet-btc@1.0.0-beta.13, listUnspent recibe una
  // dirección. El transporte público la convierte internamente al mismo
  // scripthash Electrum calculado arriba; pasarle el hash lo convertiría dos
  // veces y sería incorrecto para esta versión instalada.
  const rawUtxos = await withTimeout(
    client.listUnspent(address),
    ELECTRUM_TIMEOUT_MS,
    `Consulta de UTXOs para ${address}`
  )

  if (!Array.isArray(rawUtxos)) {
    throw new Error('Electrum devolvió una lista de UTXOs inválida.')
  }

  return rawUtxos.map((utxo) => {
    if (!/^[0-9a-f]{64}$/i.test(utxo.tx_hash) || !Number.isSafeInteger(utxo.tx_pos)) {
      throw new Error('Electrum devolvió un UTXO con TXID o VOUT inválido.')
    }
    const height = Number(utxo.height ?? 0)
    const value = BigInt(utxo.value)
    if (!Number.isSafeInteger(height) || value < 0n) {
      throw new Error('Electrum devolvió un UTXO con altura o valor inválido.')
    }

    return {
      txid: utxo.tx_hash,
      vout: utxo.tx_pos,
      value,
      height,
      status: height > 0 ? 'confirmed' : 'unconfirmed'
    }
  })
}

async function getAccountInfo(account, client, address) {
  const balance = BigInt(await withTimeout(
    account.getBalance(),
    ELECTRUM_TIMEOUT_MS,
    `Consulta de balance para ${address}`
  ))
  const utxos = await getUtxos(client, address)
  return { address, balance, utxos }
}

function serializeUtxos(utxos) {
  return utxos.map((utxo) => ({
    txid: utxo.txid,
    vout: utxo.vout,
    valueSats: utxo.value.toString(),
    valueBTC: satsToBtc(utxo.value),
    height: utxo.height,
    status: utxo.status
  }))
}

function serializeTransfers(transfers) {
  return transfers.map((transfer) => ({
    txid: transfer.txid,
    direction: transfer.direction,
    valueSats: BigInt(transfer.value).toString(),
    height: Number(transfer.height),
    status: Number(transfer.height) > 0 ? 'confirmed' : 'unconfirmed',
    ...(transfer.fee == null ? {} : { feeSats: BigInt(transfer.fee).toString() }),
    ...(transfer.recipient ? { recipient: transfer.recipient } : {})
  }))
}

function printUtxos(utxos) {
  if (utxos.length === 0) {
    console.log('No se encontraron UTXOs.')
    return
  }

  utxos.forEach((utxo, index) => {
    console.log(`\nUTXO #${index + 1}`)
    console.log(`TXID: ${utxo.txid}`)
    console.log(`VOUT: ${utxo.vout}`)
    console.log(`VALUE: ${utxo.value} sat`)
    console.log(`VALUE BTC: ${satsToBtc(utxo.value)} BTC`)
    console.log(`HEIGHT: ${utxo.height}`)
    console.log(`STATUS: ${utxo.status}`)
  })
}

function printTransfers(label, transfers) {
  console.log(`\n${label}`)
  if (transfers.length === 0) {
    console.log('Sin movimientos detectados.')
    return
  }

  transfers.forEach((transfer, index) => {
    console.log(`\nMovimiento #${index + 1}`)
    console.log(`TXID: ${transfer.txid}`)
    console.log(`Direction: ${transfer.direction}`)
    console.log(`Value: ${transfer.value} sat`)
    console.log(`Height: ${transfer.height}`)
    if (transfer.fee != null) console.log(`Fee: ${transfer.fee} sat`)
    if (transfer.recipient) console.log(`Recipient: ${transfer.recipient}`)
  })
}

export function assertPublicResults(value, secretValues) {
  const visit = (current, path = 'results') => {
    if (typeof current === 'bigint') {
      throw new Error(`BigInt sin serializar en ${path}.`)
    }
    if (!current || typeof current !== 'object') return

    for (const [key, child] of Object.entries(current)) {
      if (/(mnemonic|seed|private|password|secret)/i.test(key)) {
        throw new Error(`results.json contiene un campo secreto: ${path}.${key}`)
      }
      visit(child, `${path}.${key}`)
    }
  }

  visit(value)
  const serialized = JSON.stringify(value)
  for (const secret of secretValues.filter(Boolean)) {
    if (serialized.includes(secret)) {
      throw new Error('results.json contiene material secreto de una wallet.')
    }
  }
}

async function savePublicResults(results, state) {
  assertPublicResults(results, [state.wallets.originMnemonic, state.wallets.destinationMnemonic])
  await writeJsonAtomic(RESULTS_PATH, results, 0o644)
}

function buildPublicResults({ state, endpoint, originInfo, destinationInfo, originTransfers = [], destinationTransfers = [], status }) {
  const initialBalanceSats = state.preTransaction?.balanceSats ?? originInfo.balance.toString()
  const initialUtxos = state.preTransaction?.utxos ?? serializeUtxos(originInfo.utxos)

  return {
    network: NETWORK_LABEL,
    timestamp: new Date().toISOString(),
    electrumServer: `${endpoint.host}:${endpoint.port} (${endpoint.protocol})`,
    walletOrigin: {
      address: originInfo.address,
      initialBalanceSats,
      initialUtxos,
      transfers: serializeTransfers(originTransfers)
    },
    walletDestination: {
      address: destinationInfo.address,
      transfers: serializeTransfers(destinationTransfers)
    },
    transaction: {
      amountSats: SEND_AMOUNT_SATS.toString(),
      amountBTC: satsToBtc(SEND_AMOUNT_SATS),
      confirmationTargetBlocks: CONFIRMATION_TARGET_BLOCKS,
      txid: state.txid,
      feeSats: state.fee,
      status
    },
    finalState: {
      originBalanceSats: originInfo.balance.toString(),
      destinationBalanceSats: destinationInfo.balance.toString(),
      originUtxos: serializeUtxos(originInfo.utxos),
      destinationUtxos: serializeUtxos(destinationInfo.utxos)
    }
  }
}

async function getTransfers(account) {
  const transfers = await withTimeout(
    account.getTransfers({ direction: 'all', limit: 100, skip: 0 }),
    ELECTRUM_TIMEOUT_MS * 2,
    'Consulta de movimientos'
  )
  return Array.isArray(transfers) ? transfers : []
}

async function getReceiptStatus(account, txid) {
  if (!txid) return 'No transmitida'
  try {
    const receipt = await withTimeout(
      account.getTransactionReceipt(txid),
      ELECTRUM_TIMEOUT_MS,
      'Consulta del recibo de transacción'
    )
    return receipt ? 'Confirmed' : 'Broadcast / unconfirmed'
  } catch (error) {
    console.warn(`Aviso: el recibo todavía no pudo consultarse (${error.message}).`)
    return 'Broadcast / unconfirmed'
  }
}

async function confirmBroadcast() {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await readline.question('\n¿Deseas transmitir esta transacción a Bitcoin Testnet? (y/N) ')
    return answer.trim().toLowerCase() === 'y'
  } catch {
    return false
  } finally {
    readline.close()
  }
}

function printWallets(created, addressOrigin, addressDestination, balanceOrigin) {
  section(created ? 'WALLETS GENERADAS' : 'WALLETS CARGADAS')
  console.log('\nWALLET ORIGEN')
  console.log(`Address: ${addressOrigin}`)
  console.log('\nWALLET DESTINO')
  console.log(`Address: ${addressDestination}`)
  console.log('\nBalance origen:')
  console.log(`${balanceOrigin} sat`)
  console.log(`${satsToBtc(balanceOrigin)} BTC`)
}

function printFaucetInstructions(addressOrigin, firstRun) {
  section('ACCIÓN MANUAL REQUERIDA')
  if (!firstRun) {
    console.log('\nNo se detectaron fondos todavía.')
    console.log('Vuelve a intentar en unos minutos.\n')
  }
  console.log('1. Copia la dirección de WALLET ORIGEN:')
  console.log(`   ${addressOrigin}`)
  console.log('2. Abre:')
  console.log('   https://coinfaucet.eu/en/btc-testnet/')
  console.log('3. Solicita BTC Testnet.')
  console.log('4. Espera que la transacción sea transmitida.')
  console.log('5. Vuelve a ejecutar:\n')
  console.log('   npm start')
  console.log('\nEl programa detectará automáticamente los fondos.')
}

async function showFinalState(context, status) {
  const {
    state,
    endpoint,
    client,
    accountOrigin,
    accountDestination,
    addressOrigin,
    addressDestination
  } = context

  const originInfo = await getAccountInfo(accountOrigin, client, addressOrigin)
  const destinationInfo = await getAccountInfo(accountDestination, client, addressDestination)
  const [originTransfers, destinationTransfers] = await Promise.all([
    getTransfers(accountOrigin),
    getTransfers(accountDestination)
  ])

  section('UTXOS DESPUÉS DE LA TRANSACCIÓN')
  console.log('\nWALLET ORIGEN')
  printUtxos(originInfo.utxos)
  console.log('\nWALLET DESTINO')
  printUtxos(destinationInfo.utxos)

  section('TRANSFER HISTORY')
  printTransfers('WALLET ORIGEN', originTransfers)
  printTransfers('WALLET DESTINO', destinationTransfers)

  section('BALANCE FINAL')
  console.log('\nWallet origen')
  console.log(`Address: ${addressOrigin}`)
  console.log(`Balance: ${originInfo.balance} sat`)
  console.log(`Balance BTC: ${satsToBtc(originInfo.balance)} BTC`)
  console.log('\nWallet destino')
  console.log(`Address: ${addressDestination}`)
  console.log(`Balance: ${destinationInfo.balance} sat`)
  console.log(`Balance BTC: ${satsToBtc(destinationInfo.balance)} BTC`)
  console.log(`\nTransaction amount: ${state.amount ?? SEND_AMOUNT_SATS} sat`)
  console.log(`Transaction fee: ${state.fee ?? 'pendiente'} sat`)
  console.log(`TXID: ${state.txid ?? 'pendiente'}`)
  console.log(`Status: ${status}`)

  await savePublicResults(buildPublicResults({
    state,
    endpoint,
    originInfo,
    destinationInfo,
    originTransfers,
    destinationTransfers,
    status
  }), state)
}

async function recoverPendingBroadcast(context) {
  const { state, accountOrigin, addressDestination } = context
  const transfers = await getTransfers(accountOrigin)
  const candidate = transfers.find((transfer) =>
    transfer.direction === 'outgoing' &&
    BigInt(transfer.value) === SEND_AMOUNT_SATS &&
    transfer.recipient === addressDestination
  )

  if (candidate) {
    state.transactionExecuted = true
    state.transactionPending = false
    state.txid = candidate.txid
    state.amount = SEND_AMOUNT_SATS.toString()
    state.fee = candidate.fee === undefined ? null : BigInt(candidate.fee).toString()
    state.timestamp ??= new Date().toISOString()
    await saveWalletState(state)
    return true
  }
  return false
}

async function main() {
  assertSupportedNode()
  if (NETWORK !== 'testnet') throw new Error('Mainnet está bloqueada en esta práctica.')

  section('BITCOIN WDK LAB — TESTNET')
  console.log(`\nNode.js: ${process.versions.node}`)
  console.log('Network: Bitcoin Testnet')
  console.log('Mainnet: BLOQUEADA')

  const { state, created } = await loadOrCreateWalletState()
  if (created) console.log('\nWallets creadas; las seeds quedaron únicamente en wallet-state.json.')

  let client
  let walletOrigin
  let walletDestination

  try {
    const connection = await waitForElectrum()
    client = connection.client
    const endpoint = connection.endpoint
    console.log(`\nElectrum Testnet verificado: ${endpoint.host}:${endpoint.port} (${endpoint.protocol})`)

    walletOrigin = createWalletManager(state.wallets.originMnemonic, client)
    walletDestination = createWalletManager(state.wallets.destinationMnemonic, client)

    const accountOrigin = await walletOrigin.getAccount(0)
    const accountDestination = await walletDestination.getAccount(0)
    const addressOrigin = await accountOrigin.getAddress()
    const addressDestination = await accountDestination.getAddress()
    addressToElectrumScripthash(addressOrigin)
    addressToElectrumScripthash(addressDestination)

    if (addressOrigin === addressDestination) {
      throw new Error('WDK derivó la misma dirección para dos seeds independientes.')
    }
    if (state.addresses && (
      state.addresses.origin !== addressOrigin ||
      state.addresses.destination !== addressDestination
    )) {
      throw new Error('Las direcciones derivadas cambiaron respecto del estado guardado. Envío bloqueado.')
    }
    if (!state.addresses) {
      state.addresses = { origin: addressOrigin, destination: addressDestination }
      await saveWalletState(state)
    }

    const context = {
      state,
      endpoint,
      client,
      accountOrigin,
      accountDestination,
      addressOrigin,
      addressDestination
    }

    if (state.transactionPending && !state.transactionExecuted) {
      const recovered = await recoverPendingBroadcast(context)
      if (!recovered) {
        section('ENVÍO BLOQUEADO POR SEGURIDAD')
        console.log('\nExiste un intento anterior cuyo resultado no pudo verificarse.')
        console.log('El script NO volverá a enviar para evitar una transacción duplicada.')
        console.log('Comprueba la dirección y el historial antes de modificar wallet-state.json.')
        await showFinalState(context, 'Broadcast pendiente de verificación')
        return
      }
    }

    if (state.transactionExecuted) {
      section('TRANSACTION ALREADY EXECUTED')
      console.log('\nLa protección contra doble envío está activa. No se enviarán más fondos.')
      const status = await getReceiptStatus(accountOrigin, state.txid)
      await showFinalState(context, status)
      return
    }

    const [originInfo, destinationInfo] = await Promise.all([
      getAccountInfo(accountOrigin, client, addressOrigin),
      getAccountInfo(accountDestination, client, addressDestination)
    ])
    const saveCurrentResults = async (status) => savePublicResults(buildPublicResults({
      state,
      endpoint,
      originInfo,
      destinationInfo,
      status
    }), state)
    printWallets(created, addressOrigin, addressDestination, originInfo.balance)

    if (originInfo.balance === 0n) {
      printFaucetInstructions(addressOrigin, created)
      await saveCurrentResults('Awaiting faucet funds')
      return
    }

    section('FONDOS DETECTADOS')
    console.log('\nWallet: wallet_origen')
    console.log(`Address: ${addressOrigin}`)
    console.log(`Balance: ${originInfo.balance} sat`)
    console.log(`${satsToBtc(originInfo.balance)} BTC`)

    section('UTXOS ANTES DE LA TRANSACCIÓN')
    printUtxos(originInfo.utxos)

    let maxSpendable
    try {
      // Testnet puede devolver una tarifa extrema para confirmación inmediata.
      // Esta tarifa no se inventa: proviene de Electrum para el mismo objetivo
      // de bloques que se entregará a quoteSendTransaction/sendTransaction.
      const estimateBtcPerKb = await client.estimateFee(CONFIRMATION_TARGET_BLOCKS)
      const estimatedFeeRate = BigInt(Math.round(Math.max(estimateBtcPerKb * 100_000, 1)))
      maxSpendable = await withTimeout(
        accountOrigin.getMaxSpendable({ feeRate: estimatedFeeRate }),
        ELECTRUM_TIMEOUT_MS * 2,
        'Cálculo de máximo gastable'
      )
    } catch (error) {
      console.log(`\nNo se pudo preparar el gasto todavía: ${error.message}`)
      await saveCurrentResults('Funds detected; spend planning unavailable')
      return
    }

    let quote
    try {
      quote = await withTimeout(
        accountOrigin.quoteSendTransaction({
          to: addressDestination,
          value: SEND_AMOUNT_SATS,
          confirmationTarget: CONFIRMATION_TARGET_BLOCKS
        }),
        ELECTRUM_TIMEOUT_MS * 2,
        'Estimación de comisión'
      )
    } catch (error) {
      section('FONDOS INSUFICIENTES')
      console.log(`\nNo se pudo cotizar la transacción: ${error.message}`)
      console.log(`Máximo gastable actual: ${BigInt(maxSpendable.amount)} sat`)
      await saveCurrentResults('Insufficient funds for quote')
      return
    }

    const fee = BigInt(quote.fee)
    const maximum = BigInt(maxSpendable.amount)
    if (fee > MAX_TRANSACTION_FEE_SATS) {
      throw new Error(
        `Fee demasiado alto: ${fee} sat; límite de seguridad ${MAX_TRANSACTION_FEE_SATS} sat.`
      )
    }
    if (SEND_AMOUNT_SATS + fee > originInfo.balance || maximum < SEND_AMOUNT_SATS) {
      section('FONDOS INSUFICIENTES')
      console.log(`\nBalance: ${originInfo.balance} sat`)
      console.log(`Monto + fee: ${SEND_AMOUNT_SATS + fee} sat`)
      console.log(`Máximo gastable: ${maximum} sat`)
      console.log('Solicita más fondos Testnet y vuelve a ejecutar npm start.')
      await saveCurrentResults('Insufficient funds')
      return
    }

    state.preTransaction = {
      capturedAt: new Date().toISOString(),
      balanceSats: originInfo.balance.toString(),
      utxos: serializeUtxos(originInfo.utxos)
    }
    await saveWalletState(state)

    section('TRANSACCIÓN PREPARADA')
    console.log(`\nFROM:\n${addressOrigin}`)
    console.log(`\nTO:\n${addressDestination}`)
    console.log(`\nAMOUNT:\n${SEND_AMOUNT_SATS} sat\n${satsToBtc(SEND_AMOUNT_SATS)} BTC`)
    console.log(`\nESTIMATED FEE:\n${fee} sat`)
    console.log(`\nCONFIRMATION TARGET:\n${CONFIRMATION_TARGET_BLOCKS} blocks`)
    console.log(`\nMAX SPENDABLE:\n${maximum} sat`)

    if (!(await confirmBroadcast())) {
      console.log('\nTransacción cancelada. No se transmitió ningún fondo.')
      await saveCurrentResults('Cancelled before broadcast')
      return
    }

    // Se guarda el bloqueo ANTES del envío. Si el proceso cae durante el RPC,
    // una ejecución posterior consulta el historial y jamás reenvía a ciegas.
    state.transactionPending = true
    state.pendingIntent = {
      destination: addressDestination,
      amountSats: SEND_AMOUNT_SATS.toString(),
      quotedFeeSats: fee.toString(),
      confirmationTargetBlocks: CONFIRMATION_TARGET_BLOCKS,
      startedAt: new Date().toISOString()
    }
    await saveWalletState(state)

    const result = await accountOrigin.sendTransaction({
      to: addressDestination,
      value: SEND_AMOUNT_SATS,
      confirmationTarget: CONFIRMATION_TARGET_BLOCKS
    })

    state.transactionExecuted = true
    state.transactionPending = false
    state.txid = result.hash
    state.amount = SEND_AMOUNT_SATS.toString()
    state.fee = BigInt(result.fee).toString()
    state.timestamp = new Date().toISOString()
    delete state.pendingIntent
    await saveWalletState(state)

    section('TRANSACTION BROADCASTED')
    console.log(`\nTXID:\n${result.hash}`)
    console.log(`\nAmount:\n${SEND_AMOUNT_SATS} sat\n${satsToBtc(SEND_AMOUNT_SATS)} BTC`)
    console.log(`\nFee:\n${result.fee} sat`)
    console.log(`\nDestination:\n${addressDestination}`)
    console.log('\nStatus:\nBroadcast successfully')

    console.log('\nEsperando unos segundos para que Electrum actualice sus datos...')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000))
    const status = await getReceiptStatus(accountOrigin, result.hash)
    await showFinalState(context, status)
  } finally {
    try { walletOrigin?.dispose() } catch {}
    try { walletDestination?.dispose() } catch {}
    try { await client?.close() } catch {}
  }
}

function friendlyError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|timeout|Electrum/i.test(message)) {
    return `No se pudo completar la comunicación con Electrum Testnet.\n${message}`
  }
  if (/insufficient|fondos|balance/i.test(message)) {
    return `Fondos insuficientes o todavía no disponibles.\n${message}`
  }
  if (/fee|commission/i.test(message)) {
    return `La comisión no superó las validaciones de seguridad.\n${message}`
  }
  if (/address|direcci/i.test(message)) {
    return `Dirección Bitcoin Testnet inválida.\n${message}`
  }
  return message
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMainModule) {
  main().catch((error) => {
    section('ERROR')
    console.error(`\n${friendlyError(error)}`)
    if (process.env.DEBUG === '1') console.error(error.stack)
    process.exitCode = 1
  })
}
