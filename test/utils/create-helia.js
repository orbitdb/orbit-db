import { createHeliaLight } from 'helia'
import { withBitswap } from '@helia/bitswap'
import { withLibp2pLight } from '@helia/libp2p'
import * as dagCbor from '@ipld/dag-cbor'
import { MemoryBlockstore } from 'blockstore-core'
import { identify } from '@libp2p/identify'
import { webSockets } from '@libp2p/websockets'
import { webRTC } from '@libp2p/webrtc'
import { noise } from '@libp2p/noise'
import { yamux } from '@libp2p/yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'

const isBrowser = () => typeof window !== 'undefined'

const Libp2pOptions = {
  addresses: {
    listen: ['/ip4/0.0.0.0/tcp/0/ws']
  },
  transports: [
    webSockets()
  ],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: {
    denyDialMultiaddr: () => false
  },
  services: {
    identify: identify(),
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true })
  }
}

/**
 * A basic Libp2p configuration for browser nodes.
 */
const Libp2pBrowserOptions = {
  addresses: {
    listen: ['/webrtc', '/p2p-circuit']
  },
  transports: [
    webSockets(),
    webRTC(),
    circuitRelayTransport()
  ],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: {
    denyDialMultiaddr: () => false
  },
  services: {
    identify: identify(),
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true })
  }
}

export default async ({ directory } = {}) => {
  const dir = process.env.IS_BROWSER
    ? 'blocks'
    : directory ? `${directory}/blocks` : 'blocks'

  const Blockstore = process.env.IS_BROWSER
    ? (await import('blockstore-idb')).IDBBlockstore
    : directory ? (await import('blockstore-fs')).FsBlockstore : MemoryBlockstore

  const options = isBrowser() ? Libp2pBrowserOptions : Libp2pOptions

  const blockstore = new Blockstore(dir)

  if (blockstore.open) {
    await blockstore.open()
  }

  // Helia creates libp2p itself when the node starts, so pass the libp2p
  // options rather than a libp2p instance. The light constructors keep test
  // nodes isolated: Helia's default libp2p config (bootstrappers, discovery,
  // extra services) is not added for keys these options omit, and Helia's
  // HTTP routing and trustless gateway block broker are left out.
  // dag-cbor is registered so OrbitDB's blocks can be pinned.
  // The options are copied because withLibp2pLight writes privateKey,
  // nodeInfo and datastore onto them; sharing the module-level object would
  // give every node the same peer id.
  const helia = withBitswap(withLibp2pLight(createHeliaLight({ blockstore, codecs: [dagCbor] }), { ...options }))

  return helia.start()
}
