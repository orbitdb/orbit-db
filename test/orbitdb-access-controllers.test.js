import { strictEqual, deepStrictEqual, notStrictEqual, rejects } from 'assert'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { toString as uint8ArrayToString } from 'uint8arrays/to-string'
import { rimraf } from 'rimraf'
import OrbitDB from '../src/orbitdb.js'
import { IPFSAccessController, OrbitDBAccessController, useAccessController, getAccessController } from '../src/access-controllers/index.js'
import { Entry } from '../src/oplog/index.js'
import { KeyValueIndexed } from '../src/databases/index.js'
import pathJoin from '../src/utils/path-join.js'
import createHelia from './utils/create-helia.js'

const type = 'custom!'

const CustomAccessController = () => async ({ orbitdb, identities, address }) => {
  address = pathJoin('/', type, 'controller')

  return {
    address
  }
}

CustomAccessController.type = type

// Allows the database's creator to write and decides by the entry's identity
// alone: it does not compare the entry's key with the identity's public key,
// and it does not hand out identities for the log to do so.
const ByIdentityAccessController = () => async ({ orbitdb, identities, address }) => {
  address = pathJoin('/', ByIdentityAccessController.type, 'controller')

  const canAppend = async (entry) => {
    const identity = await identities.getIdentity(entry.identity)
    return identity != null && identity.id === orbitdb.identity.id
  }

  return {
    address,
    canAppend
  }
}

ByIdentityAccessController.type = 'by-identity'

describe('Add a custom access controller', function () {
  this.timeout(5000)

  let ipfs
  let orbitdb

  before(async () => {
    ipfs = await createHelia()
    orbitdb = await OrbitDB({ ipfs })
  })

  after(async () => {
    if (orbitdb) {
      await orbitdb.stop()
    }

    if (ipfs) {
      await ipfs.stop()
    }

    await rimraf('./orbitdb')
    await rimraf('./ipfs1')
  })

  describe('Default supported access controllers', function () {
    it('returns default supported access controllers', async () => {
      deepStrictEqual(getAccessController('ipfs'), IPFSAccessController)
      deepStrictEqual(getAccessController('orbitdb'), OrbitDBAccessController)
    })

    it('throws and error if custom access controller hasn\'t been added', async () => {
      let err
      try {
        const db = await orbitdb.open('hello', { AccessController: CustomAccessController() })

        await db.close()
        await orbitdb.open(db.address)
      } catch (e) {
        err = e
      }
      notStrictEqual(err, undefined)
      strictEqual(err.message, 'AccessController type \'custom!\' is not supported')
    })
  })

  describe('Custom access controller', function () {
    before(() => {
      useAccessController(CustomAccessController)
    })

    it('create a database with the custom access controller', async () => {
      const name = 'hello custom AC'
      const db = await orbitdb.open(name, { AccessController: CustomAccessController() })
      strictEqual(db.access.address, '/custom!/controller')
    })

    it('throws and error if custom access controller has no type', async () => {
      const NoTypeCustomAccessController = () => async () => {
      }

      let err
      try {
        useAccessController(NoTypeCustomAccessController)
      } catch (e) {
        err = e.toString()
      }

      strictEqual(err, 'Error: AccessController does not contain required field \'type\'.')
    })

    it('returns custom access controller after adding it', async () => {
      deepStrictEqual(getAccessController(type), CustomAccessController)
    })
  })
})

describe('A custom access controller that decides by identity alone', function () {
  this.timeout(5000)

  let ipfs
  let orbitdb

  before(async () => {
    ipfs = await createHelia()
    orbitdb = await OrbitDB({ ipfs })
  })

  after(async () => {
    if (orbitdb) {
      await orbitdb.stop()
    }

    if (ipfs) {
      await ipfs.stop()
    }

    await rimraf('./orbitdb')
    await rimraf('./ipfs1')
  })

  const databases = {
    events: () => ({ type: 'events' }),
    documents: () => ({ type: 'documents' }),
    keyvalue: () => ({ type: 'keyvalue' }),
    'keyvalue-indexed': () => ({ Database: KeyValueIndexed() })
  }

  for (const [name, options] of Object.entries(databases)) {
    it(`doesn't join an entry signed with another key than its identity's into a ${name} database`, async () => {
      const db = await orbitdb.open(`by-identity-${name}`, { ...options(), AccessController: ByIdentityAccessController() })

      strictEqual(db.access.identities, orbitdb.identities)

      // Signed with a key of the impostor's own, naming the creator's identity.
      const key = await generateKeyPair('secp256k1')
      const impostor = {
        publicKey: uint8ArrayToString(key.publicKey.raw, 'base16'),
        hash: orbitdb.identity.hash,
        sign: async (_, data) => uint8ArrayToString(await key.sign(data), 'base16')
      }
      const forged = await Entry.create(impostor, db.address, { op: 'PUT', key: 'forged', value: { _id: 'forged' } })
      const received = await Entry.decode((await Entry.encode(forged)).bytes)

      await rejects(db.log.joinEntry(received), /Could not validate signature for entry/)
      strictEqual((await db.log.values()).length, 0)

      await db.close()
    })
  }
})
