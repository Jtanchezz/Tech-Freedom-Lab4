# Bitcoin WDK Lab — Testnet

Práctica universitaria para crear dos wallets BIP-84, consultar fondos y UTXOs reales mediante Electrum y enviar `50,000 sat` en Bitcoin Testnet con `@tetherto/wdk-wallet-btc`. Incluye el script de automatización y un informe visual autocontenido para GitHub Pages.

La cotización usa el estimador Electrum de WDK con un objetivo de 12 bloques. No fija manualmente una tarifa `sat/vB`; el límite de seguridad rechaza cualquier comisión total superior a `10,000 sat`.

## Requisitos y arranque

```bash
node --version
npm install
npm start
```

Se requiere Node.js 20.19.0 o superior. Este proyecto fija también Node 20.20.2 como dependencia de desarrollo para que `npm start` use una versión compatible aunque el Node global sea anterior.

## Flujo

1. Ejecuta `npm start`.
2. Copia la dirección de `wallet_origen`.
3. Solicita fondos en <https://coinfaucet.eu/en/btc-testnet/>.
4. Espera la transmisión y vuelve a ejecutar `npm start`.
5. Revisa balance, UTXOs, máximo gastable y comisión estimada.
6. Escribe `y` únicamente si deseas transmitir la transacción real.
7. Copia el TXID mostrado.
8. Revisa `results.json`, que contiene exclusivamente datos públicos.

`wallet-state.json` conserva las dos frases semilla y el bloqueo contra doble envío. Está ignorado por Git y se crea con permisos locales restrictivos. No lo compartas, no lo subas y no lo borres mientras dure la práctica.

## Seguridad de red

La red está fijada en `testnet` y las direcciones deben ser Native SegWit `tb1...`. Antes de usar un endpoint, el script solicita por Electrum la cabecera del bloque 0 y comprueba el hash génesis de Bitcoin Testnet. Los servidores TLS provienen de la [lista Testnet del cliente Electrum](https://github.com/spesmilo/electrum/blob/master/electrum/chains/testnet/servers.json); se prueban en orden hasta encontrar uno disponible.

La API usada corresponde a `@tetherto/wdk-wallet-btc@1.0.0-beta.13` y está documentada en la [referencia oficial de WDK para Bitcoin](https://docs.wdk.tether.io/sdk/wallet-modules/wallet-btc/api-reference/).

## Comprobaciones

```bash
npm run check
```

Estas comprobaciones locales no simulan Bitcoin ni fabrican UTXOs. La ejecución normal siempre consulta un Electrum Testnet real.

## Live Demo

La URL de GitHub Pages se agregará cuando exista un repositorio remoto real. Formato esperado:

```text
https://<usuario>.github.io/<repositorio>/
```

Configuración recomendada en GitHub Pages:

- Branch: `main`
- Folder: `/ (root)`

## Repository Structure

- `index.js`: script de automatización con Tether WDK y Electrum Testnet.
- `index.html`: entregable académico visual, estático y autocontenido.
- `results.json`: snapshot público generado por la ejecución.
- `wallet-state.json`: estado local confidencial; está ignorado por Git y nunca debe publicarse.
- `test/index.test.js`: comprobaciones locales de formato y seguridad.
