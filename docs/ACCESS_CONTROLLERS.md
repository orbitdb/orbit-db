# Access Controllers

Access controllers define the write access a user has to a database. By default, write access is limited to the user who created the database. Access controllers provide a way in which write access can be expanded to users other than the database creator.

An access controller is passed when a database is opened for the first time. Once created, the database's write access will be limited to only those users who are listed. By default, only the user creating the database will have write access.

Different access controllers can be assigned to the database using the `AccessController` param and passing it to OrbitDB's `open` function.

```js
import { createLibp2p } from 'libp2p'
import { createHelia } from 'helia'
import { createOrbitDB } from '@orbitdb/core'
import { FsBlockstore } from 'blockstore-fs'
import { Libp2pOptions } from './config/libp2p.js'
import * as SomeAccessController from 'some-access-controller.js'

const blockstore = new FsBlockstore('./ipfs/blocks')
const libp2p = await createLibp2p(Libp2pOptions)
const ipfs = await createHelia({ libp2p, blockstore })

const orbitdb = await createOrbitDB({ ipfs })

const db = orbitdb.open('my-db', { AccessController: SomeAccessController() })
```

OrbitDB is bundled with two AccessControllers; IPFSAccessController, an immutable access controller which uses IPFS to store the access settings, and OrbitDBAccessController, a mutable access controller which uses OrbitDB's keyvalue database to store one or more permissions.

## IPFS Access Controller

By default, the database `db` will use the IPFSAccessController and allow only the creator to write to the database.

```js
const orbitdb = await createOrbitDB({ ipfs })
const db = orbitdb.open('my-db')

await db.add('hello world') // only orbitdb.identity.id can write to the db.
```

To change write access, pass the IPFSAccessController with the `write` parameter and an array of one or more Identity ids:

```js
import { createLibp2p } from 'libp2p'
import { createHelia } from 'helia'
import { FsBlockstore } from 'blockstore-fs'
import { createOrbitDB, Identities, IPFSAccessController } from '@orbitdb/core'
import { Libp2pOptions } from './config/libp2p.js'

const blockstore = new FsBlockstore('./ipfs')
const libp2p = await createLibp2p(Libp2pOptions)
const ipfs = await createHelia({ libp2p, blockstore })

const identities = await Identities()
const anotherIdentity = identities.createIdentity('userB')

// OrbitDB will create an identity using the id 'UserA'.
const orbitdb = await createOrbitDB({ ipfs, id: 'userA' })

// Open a db with write access for userA and userB.
const db = orbitdb.open('my-db', { AccessController: IPFSAccessController({ write: [orbitdb.identity.id, anotherIdentity.id]) })
```

To allow anyone to write to the database, specify the wildcard '*':

```js
import { createLibp2p } from 'libp2p'
import { createHelia } from 'helia'
import { FsBlockstore } from 'blockstore-fs'
import { createOrbitDB, Identities, IPFSAccessController } from '@orbitdb/core'
import { Libp2pOptions } from './config/libp2p.js'

const blockstore = new FsBlockstore('./ipfs/blocks')
const libp2p = await createLibp2p(Libp2pOptions)
const ipfs = await createHelia({ libp2p })

const orbitdb = await createOrbitDB({ ipfs })

const db = orbitdb.open('my-db', { AccessController: IPFSAccessController({ write: ['*'] }) })
```

**The access information cannot be changed after the initial setup (as it is immutable).** If different write access is needed, you will need to set up a new database and associated IPFSAccessController. It is important to note that this will change the address of the database.

## OrbitDB Access Controller

The OrbitDB access controller provides configurable write access using grant and revoke.

```js
import { createLibp2p } from 'libp2p'
import { createHelia } from 'helia'
import { FsBlockstore } from 'blockstore-fs'
import { createOrbitDB, Identities, OrbitDBAccessController } from '@orbitdb/core'
import { Libp2pOptions } from './config/libp2p.js'

const blockstore = new FsBlockstore('./ipfs/blocks')
const libp2p = await createLibp2p(Libp2pOptions)
const ipfs = await createHelia({ libp2p })

const orbitdb = await createOrbitDB({ ipfs })

const identities = await Identities({ ipfs })
const anotherIdentity = identities.createIdentity('userB')

const db = orbitdb.open('my-db', { AccessController: OrbitDBAccessController({ write: [orbitdb.identity.id, anotherIdentity.id]) })

db.access.grant('write', anotherIdentity.id)
db.access.revoke('write', anotherIdentity.id)
```

When granting or revoking access, a capability and the identity's id must be defined.

Grant and revoke are not limited to 'write' access only. A custom access capability can be specified, for example, `db.access.grant('custom-access', identity1.id)`.

The OrbitDBAccessController is a mutable access controller. Granting and revoking access does not change the address of the database.

## Custom Access Controller

Access can be customized by implementing a custom access controller. To implement a custom access controller, specify:

- A partial function with the function signature `async ({ orbitdb, identities, address })`,
- A `type` constant,
- A canAppend function with the param `entry` and a boolean return type.

The canAppend function must return true if the entry can be appended to the log or false otherwise.

```js
const type = 'custom'

const CustomAccessController = () => async ({ orbitdb, identities, address }) => {
  address = '/custom/access-controller'

  const canAppend = (entry) => {
    // return true if the entry can be appended to the log, false otherwise.
  }
}

CustomAccessController.type = type

export default CustomAccessController
```

Additional configuration can be passed to the access controller by adding one or more parameters to the `CustomAccessController` function. For example, passing a configurable object parameter with the variable `write`:

```js
const CustomAccessController = ({ write }) => async ({ orbitdb, identities, address }) => {
}
```

### The canAppend function

The main driver of the access controller is the canAppend function. This specifies whether an identity can or cannot add an item to the operations log (or any other mechanism requiring access authorization).

How the custom access controller evaluates access will be determined by its use case, but in most instances, the canAppend function will want to check whether the entry being created can be written to the database (and underlying operations log). Therefore, the entry's identity will need to be used to retrieve the identity's id:

```js
write = [identity.id]

const canAppend = async (entry) => {
  const writerIdentity = await identities.getIdentity(entry.identity)
  if (!writerIdentity) {
    return false
  }

  const { id } = writerIdentity

  if (write.includes(id) || write.includes('*')) {
    return identities.verifyIdentity(writerIdentity)
  }
  return false
}
```

In the above example, the `entry.identity` will be the hash of the identity. Using this hash, the entire identity can be retrieved and the identity's id is used to verify write access. `write.includes('*')` is wildcard write and would allow any identity to write to the operations log.

The access controller decides whether an identity may write. Whether an entry really was written by the identity it names is checked by the operations log: it verifies the entry's signature and requires the entry's `key` to be the public key of that identity. To load the identity, the log uses the access controller's `identities` property. When a database is opened with OrbitDB, that property is set on a custom access controller that does not have one. An access controller that is passed to a `Log` directly should return `identities` itself:

```js
return {
  type,
  address,
  identities,
  canAppend
}
```

Without it, the log can only check an entry's signature against the key the entry carries, and it is then up to `canAppend` to compare `entry.key` with the identity's `publicKey`.

The Identities getIdentity function will fetch the identity from the Identities storage, requesting it from the remote peer if it is not available locally. To synchronize identities across peers, IPFSStorage must be used. To enable IPFSStorage for Identities, pass either an instance of IPFS or an IPFS-enabled storage to the Identities function.

To pass IPFS to Identities:

```
const identities = await Identities({ ipfs })
```

To pass IPFS-enabled storage:

```
const storage = await IPFSStorage({ ipfs })
const identities = await Identities{{ storage })
```

### Using a custom access controller with OrbitDB

Before passing the custom access controller to the `open` function, it must be added to OrbitDB's AccessControllers:

```js
import { createLibp2p } from 'libp2p'
import { createHelia } from 'helia'
import { FsBlockstore } from 'blockstore-fs'
import { createOrbitDB, useAccessController } from '@orbitdb/core'
import { Libp2pOptions } from './config/libp2p.js'

const blockstore = new FsBlockstore('./ipfs/blocks')
const libp2p = await createLibp2p(Libp2pOptions)
const ipfs = await createHelia({ libp2p, blockstore })

useAccessController(CustomAccessController)
const orbitdb = await createOrbitDB({ ipfs })
const db = await orbitdb.open('my-db', { AccessController: CustomAccessController(params) })
```
