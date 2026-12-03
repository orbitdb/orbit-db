import { strictEqual, notStrictEqual } from 'assert'
import { rimraf } from 'rimraf'
import { copy } from 'fs-extra'
import { createLibp2p } from 'libp2p'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { gossipsub } from '@libp2p/gossipsub'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { Circuit } from '@multiformats/multiaddr-matcher'
import Sync from '../src/sync.js'
import { Log, Identities, KeyStore } from '../src/index.js'
import waitFor from './utils/wait-for.js'
import testKeysPath from './fixtures/test-keys-path.js'

const keysPath = './testkeys'

const isBrowser = () => typeof window !== 'undefined'

// Two peers that reach each other only through a circuit relay: the
// connection between them is limited (the relay's default limits, 128 KiB and
// 2 minutes), as it is between two browsers before the connection is upgraded
// to a direct one. The heads exchange is small and must work over it.
const peer = () => createLibp2p({
  addresses: {
    listen: ['/p2p-circuit']
  },
  transports: [
    webSockets(),
    circuitRelayTransport()
  ],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: {
    denyDialMultiaddr: () => false
  },
  services: {
    identify: identify(),
    // The subscription events that start the heads exchange come from
    // gossipsub, which needs the same option.
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, runOnLimitedConnection: true })
  }
})

describe('Sync protocol over a limited connection', function () {
  if (isBrowser()) {
    return
  }

  this.timeout(30000)

  let relay, libp2p1, libp2p2
  let keystore
  let testIdentity1, testIdentity2

  before(async () => {
    relay = await createLibp2p({
      addresses: {
        listen: ['/ip4/127.0.0.1/tcp/0/ws']
      },
      transports: [webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        identify: identify(),
        relay: circuitRelayServer()
      }
    })

    ;[libp2p1, libp2p2] = await Promise.all([peer(), peer()])

    // Both peers hold a reservation on the relay; neither listens anywhere else.
    await libp2p1.dial(relay.getMultiaddrs()[0])
    await libp2p2.dial(relay.getMultiaddrs()[0])

    let address1
    await waitFor(() => {
      address1 = libp2p1.getMultiaddrs().find(ma => Circuit.matches(ma))
      return address1 != null
    }, () => true)

    await libp2p2.dial(address1)

    await copy(testKeysPath, keysPath)
    keystore = await KeyStore({ path: keysPath })
    const identities = await Identities({ keystore })
    testIdentity1 = await identities.createIdentity({ id: 'userA' })
    testIdentity2 = await identities.createIdentity({ id: 'userB' })
  })

  after(async () => {
    await libp2p1?.stop()
    await libp2p2?.stop()
    await relay?.stop()
    if (keystore) {
      await keystore.close()
    }
    await rimraf(keysPath)
  })

  it('the peers are connected through the relay only', () => {
    const connections = libp2p2.getConnections(libp2p1.peerId)
    strictEqual(connections.length, 1)
    notStrictEqual(connections[0].limits, undefined)
  })

  it('exchanges heads', async () => {
    let sync1, sync2
    let log1, log2
    let syncedHead

    try {
      log1 = await Log(testIdentity1, { logId: 'synclog-limited' })
      log2 = await Log(testIdentity2, { logId: 'synclog-limited' })

      const expectedEntry = await log1.append('hello over a relay')

      const onSynced = async (entry) => {
        if (await log2.joinEntry(entry)) {
          syncedHead = entry
        }
      }

      sync1 = await Sync({ ipfs: { libp2p: libp2p1 }, log: log1, onSynced: () => {} })
      sync2 = await Sync({ ipfs: { libp2p: libp2p2 }, log: log2, onSynced })

      await waitFor(() => syncedHead != null, () => true)

      strictEqual(syncedHead.hash, expectedEntry.hash)
      strictEqual((await log2.heads())[0].hash, expectedEntry.hash)
    } finally {
      await sync1?.stop()
      await sync2?.stop()
      await log1?.close()
      await log2?.close()
    }
  })
})
