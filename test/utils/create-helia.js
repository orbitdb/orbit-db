import { createHelia } from 'helia'
import { bitswap } from '@helia/block-brokers'
import { createLibp2p } from 'libp2p'
import { MemoryBlockstore } from 'blockstore-core'
import { identify } from '@libp2p/identify'
import { webSockets } from '@libp2p/websockets'
import { webRTC } from '@libp2p/webrtc'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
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

  const libp2p = await createLibp2p({ ...options })

  const blockstore = new Blockstore(dir)

  if (blockstore.open) {
    await blockstore.open()
  }

  const heliaOptions = {
    blockstore,
    libp2p,
    blockBrokers: [bitswap()]
  }

  return createHelia({ ...heliaOptions })
}
