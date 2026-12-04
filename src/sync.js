import PQueue from 'p-queue'
import { EventEmitter } from 'events'
import { TimeoutController } from 'timeout-abort-controller'
import pathJoin from './utils/path-join.js'
import { Entry } from './oplog/index.js'

const DefaultTimeout = 30000 // 30 seconds

/**
 * Concatenates two byte arrays into a new one.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @return {Uint8Array}
 * @private
 */
const concatBytes = (a, b) => {
  if (a.length === 0) return b
  if (b.length === 0) return a

  const joined = new Uint8Array(a.length + b.length)
  joined.set(a, 0)
  joined.set(b, a.length)
  return joined
}

/**
 * Returns the length of one dag-cbor item at `offset`, or 0 when the bytes
 * seen so far do not yet hold a complete item.
 *
 * dag-cbor is encoded with definite lengths only, so every item declares its
 * own size up front; the headers of nested items add up to the size of the
 * whole. That makes this a pure length walk with no decoding and no
 * allocation, which is what lets the heads exchange find the boundaries
 * between entries that a stream merged into, or split across, chunks.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @return {number}
 * @private
 */
const cborItemLength = (bytes, offset = 0) => {
  if (offset >= bytes.length) return 0

  const initial = bytes[offset]
  const major = initial >> 5
  const additional = initial & 0x1f

  let headerLength = 1
  let argument = additional
  if (additional === 24) {
    if (offset + 2 > bytes.length) return 0
    headerLength = 2
    argument = bytes[offset + 1]
  } else if (additional === 25) {
    if (offset + 3 > bytes.length) return 0
    headerLength = 3
    argument = (bytes[offset + 1] << 8) | bytes[offset + 2]
  } else if (additional === 26) {
    if (offset + 5 > bytes.length) return 0
    headerLength = 5
    argument = bytes[offset + 1] * 0x1000000 + ((bytes[offset + 2] << 16) | (bytes[offset + 3] << 8) | bytes[offset + 4])
  } else if (additional === 27) {
    if (offset + 9 > bytes.length) return 0
    headerLength = 9
    let value = 0n
    for (let i = 1; i <= 8; i++) {
      value = (value << 8n) | BigInt(bytes[offset + i])
    }
    // Only used as a length; anything this large cannot fit in a chunk.
    argument = Number(value)
  } else if (additional === 31) {
    // dag-cbor rejects indefinite lengths, so this is a malformed entry.
    throw new Error('CBOR decode error: indefinite length is not allowed in dag-cbor')
  } else if (additional > 27) {
    throw new Error('CBOR decode error: reserved additional information ' + additional)
  }

  if (major === 0 || major === 1) {
    return headerLength
  }

  if (major === 7) {
    // Simple values and floats carry their whole payload in the header.
    return headerLength
  }

  if (major === 2 || major === 3) {
    // Byte and text strings: the argument is the payload length.
    const end = offset + headerLength + argument
    if (end > bytes.length) return 0
    return headerLength + argument
  }

  if (major === 6) {
    // Tag: a header followed by exactly one item, eg the CID tag 42.
    const tagged = cborItemLength(bytes, offset + headerLength)
    if (tagged === 0) return 0
    return headerLength + tagged
  }

  // Arrays (major 4) hold `argument` items; maps (major 5) hold that many
  // key/value pairs, ie twice as many items.
  const items = argument * (major === 5 ? 2 : 1)
  let position = offset + headerLength
  for (let i = 0; i < items; i++) {
    const item = cborItemLength(bytes, position)
    if (item === 0) return 0
    position += item
  }

  return position - offset
}

/**
 * @module Sync
 * @description
 * The Sync Protocol for OrbitDB synchronizes the database operations {@link module:Log} between multiple peers.
 *
 * The Sync Protocol sends and receives heads between multiple peers,
 * both when opening a database and when a database is updated, ie.
 * new entries are appended to the log.
 *
 * When Sync is started, a peer subscribes to a pubsub topic of the log's id.
 * Upon subscribing to the topic, peers already connected to the topic receive
 * the subscription message and "dial" the subscribing peer using a libp2p
 * custom protocol. Once connected to the subscribing peer on a direct
 * peer-to-peer connection, the dialing peer and the subscribing peer exchange
 * the heads of the Log each peer currently has. Once completed, the peers have
 * the same "local state".
 *
 * Once the initial sync has completed, peers notify one another of updates to
 * the log, ie. updates to the database, using the initially opened pubsub
 * topic subscription. A peer with new heads broadcasts changes to other peers
 * by publishing the updated heads to the pubsub topic. Peers subscribed to the
 * same topic will then receive the update and will update their log's state,
 * the heads, accordingly.
 *
 * The Sync Protocol is eventually consistent. It guarantees that once all
 * messages have been sent and received, peers will observe the same log state
 * and values. The Sync Protocol does not guarantee the order in which messages
 * are received or even that a message is recieved at all, nor any timing on
 * when messages are received.
 *
 * @example
 * // Using defaults
 * const sync = await Sync({ ipfs, log, onSynced: (peerId, heads) => ... })
 *
 * @example
 * // Using all parameters
 * const sync = await Sync({ ipfs, log, events, onSynced: (peerId, heads) => ..., start: false })
 * sync.events.on('join', (peerId, heads) => ...)
 * sync.events.on('leave', (peerId) => ...)
 * sync.events.on('error', (err) => ...)
 * await sync.start()
 */

/**
 * Creates a Sync instance for sychronizing logs between multiple peers.
 *
 * @function
 * @param {Object} params One or more parameters for configuring Sync.
 * @param {IPFS} params.ipfs An IPFS instance.
 * @param {Log} params.log The log instance to sync.
 * @param {EventEmitter} [params.events] An event emitter to use. Events
 * emitted are 'join', 'leave' and 'error'. If the parameter is not provided,
 * an EventEmitter will be created.
 * @param {onSynced} [params.onSynced] A callback function that is called after
 * the peer has received heads from another peer.
 * @param {Boolean} [params.start] True if sync should start automatically,
 * false otherwise. Defaults to true.
 * @return {module:Sync~Sync} sync An instance of the Sync Protocol.
 * @memberof module:Sync
 * @instance
 */
const Sync = async ({ ipfs, log, events, onSynced, start, timeout }) => {
  /**
   * @namespace module:Sync~Sync
   * @description The instance returned by {@link module:Sync}.
   */

  /**
   * Callback function when new heads have been received from other peers.
   * @callback module:Sync~Sync#onSynced
   * @param {PeerID} peerId PeerID of the peer who we received heads from
   * @param {Entry[]} heads An array of Log entries
   */

  /**
   * Event fired when when a peer has connected and the exchange of
   * heads has been completed.
   * @event module:Sync~Sync#join
   * @param {PeerID} peerId PeerID of the peer who we received heads from
   * @param {Entry[]} heads An array of Log entries
   * @example
   * sync.events.on('join', (peerID, heads) => ...)
   */

  /**
   * Event fired when a peer leaves the sync protocol.
   * @event module:Sync~Sync#leave
   * @param {PeerID} peerId PeerID of the peer who left
   * @example
   * sync.events.on('leave', (peerID) => ...)
   */

  /**
   * Event fired when an error occurs.
   * @event module:Sync~Sync#error
   * @param {Error} error The error that occured
   * @example
   * sync.events.on('error', (error) => ...)
   */

  if (!ipfs) throw new Error('An instance of ipfs is required.')
  if (!log) throw new Error('An instance of log is required.')

  const libp2p = ipfs.libp2p
  const pubsub = ipfs.libp2p.services.pubsub

  const address = log.id
  const headsSyncAddress = pathJoin('/orbitdb/heads/', address)

  const queue = new PQueue({ concurrency: 1 })

  /**
   * Set of currently connected peers for the log for this Sync instance.
   * @name peers
   * @†ype Set
   * @memberof module:Sync~Sync
   * @instance
   */
  const peers = new Set()

  /**
   * Event emitter that emits Sync changes. See Events section for details.
   * @†ype EventEmitter
   * @memberof module:Sync~Sync
   * @instance
   */
  events = events || new EventEmitter()

  timeout ??= DefaultTimeout

  let started = false

  const onPeerJoined = async (peerId) => {
    const heads = await log.heads()
    events.emit('join', peerId, heads)
  }

  const sendHeads = async (stream) => {
    const heads = await log.heads()
    for (const { hash } of heads) {
      const bytes = await log.storage.get(hash)
      if (bytes) {
        stream.send(bytes)
      }
    }
  }

  const receiveHeads = async (peerId, stream) => {
    let buffered = new Uint8Array(0)

    for await (const value of stream) {
      buffered = concatBytes(buffered, value.subarray())

      // A stream chunk does not always hold exactly one head. libp2p merges
      // heads that were sent separately into one chunk when the receiver is
      // not reading yet, and it splits a head that exceeds the muxer's
      // message size across chunks. Both lose the boundaries that used to be
      // implied by a chunk, so walk the dag-cbor items instead.
      let offset = 0
      for (;;) {
        const length = cborItemLength(buffered, offset)
        if (length === 0) break

        if (onSynced) {
          const headBytes = buffered.subarray(offset, offset + length)
          const entry = await Entry.decode(headBytes, log.encryption.replication?.decrypt, log.encryption.data?.decrypt)
          await onSynced(entry)
        }

        offset += length
      }

      // Keep the bytes of the head that is still arriving for the next chunk.
      if (offset > 0) {
        buffered = buffered.subarray(offset)
      }
    }

    if (started) {
      await onPeerJoined(peerId)
    }
  }

  const handleReceiveHeads = async (stream, connection) => {
    const peerId = String(connection.remotePeer)
    try {
      peers.add(peerId)
      await Promise.all([
        receiveHeads(peerId, stream),
        sendHeads(stream).then(() => stream.close())
      ])
    } catch (e) {
      peers.delete(peerId)
      events.emit('error', e)
    }
  }

  const handlePeerSubscribed = async (event) => {
    const task = async () => {
      const { peerId: remotePeer, subscriptions } = event.detail
      const peerId = String(remotePeer)
      const subscription = subscriptions.find(e => e.topic === address)
      if (!subscription) {
        return
      }
      if (subscription.subscribe) {
        if (peers.has(peerId)) {
          return
        }
        const timeoutController = new TimeoutController(timeout)
        const { signal } = timeoutController
        try {
          peers.add(peerId)
          // Heads are small and fit a circuit relay's limits, so they are
          // exchanged before a relayed connection is upgraded to a direct one.
          const stream = await libp2p.dialProtocol(remotePeer, headsSyncAddress, { signal, runOnLimitedConnection: true })
          await Promise.all([
            receiveHeads(peerId, stream),
            sendHeads(stream).then(() => stream.close())
          ])
        } catch (e) {
          peers.delete(peerId)
          if (e.name === 'UnsupportedProtocolError') {
            // Skip peer, they don't have this database currently
          } else {
            if (e.name === 'AbortError' && e.type == null) {
              e.type = 'aborted'
            }
            events.emit('error', e)
          }
        } finally {
          if (timeoutController) {
            timeoutController.clear()
          }
        }
      } else {
        peers.delete(peerId)
        events.emit('leave', peerId)
      }
    }
    queue.add(task)
  }

  const handleUpdateMessage = async message => {
    const { topic, data } = message.detail

    const task = async () => {
      try {
        if (data && onSynced) {
          const entry = await Entry.decode(data, log.encryption.replication?.decrypt, log.encryption.data?.decrypt)
          await onSynced(entry)
        }
      } catch (e) {
        events.emit('error', e)
      }
    }

    if (topic === address) {
      queue.add(task)
    }
  }

  const handlePeerDisconnected = async event => {
    peers.delete(event.detail.toString())
  }

  /**
   * Add a log entry to the Sync Protocol to be sent to peers.
   * @function add
   * @param {Entry} entry Log entry
   * @memberof module:Sync~Sync
   * @instance
   */
  const add = async (entry) => {
    if (started && entry && entry.hash) {
      const bytes = await log.storage.get(entry.hash)
      await pubsub.publish(address, bytes)
    }
  }

  /**
   * Stop the Sync Protocol.
   * @function stop
   * @memberof module:Sync~Sync
   * @instance
   */
  const stopSync = async () => {
    if (started) {
      started = false
      await queue.clear()
      pubsub.removeEventListener('subscription-change', handlePeerSubscribed)
      pubsub.removeEventListener('message', handleUpdateMessage)
      await libp2p.unhandle(headsSyncAddress)
      await pubsub.unsubscribe(address)
      libp2p.removeEventListener('peer:disconnect', handlePeerDisconnected)
      peers.clear()
    }
  }

  /**
   * Start the Sync Protocol.
   * @function start
   * @memberof module:Sync~Sync
   * @instance
   */
  const startSync = async () => {
    if (!started) {
      pubsub.addEventListener('subscription-change', handlePeerSubscribed)
      pubsub.addEventListener('message', handleUpdateMessage)
      // Subscribe to the pubsub channel for this database through which updates are sent
      await pubsub.subscribe(address)
      // Exchange head entries with peers when connected
      await libp2p.handle(headsSyncAddress, handleReceiveHeads, { runOnLimitedConnection: true })
      // Remove disconnected peers from `peers`, as otherwise they will not resync heads on reconnection
      libp2p.addEventListener('peer:disconnect', handlePeerDisconnected)
      started = true
    }
  }

  // Start Sync automatically
  if (start !== false) {
    await startSync()
  }

  return {
    add,
    stop: stopSync,
    start: startSync,
    events,
    peers
  }
}

export { Sync as default }
