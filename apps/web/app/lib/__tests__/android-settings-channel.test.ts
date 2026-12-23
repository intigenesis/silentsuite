import { expect, it } from 'vitest'
import { androidSettingsReadResults } from '../android-settings-channel'

const collection = androidSettingsReadResults.readSystemSync.shape.collections.element
const legacy = { name: 'Family', readOnly: false, removed: false }

it('accepts legacy collections and preserves optional color and zero counts independently', () => {
  for (const fields of [{}, { color: '#01ABEF' }, { itemCount: 0 }, { color: '#112233', itemCount: 12 }]) {
    const row = { ...legacy, ...fields }
    expect(collection.parse(row)).toStrictEqual(row)
  }
})

it.each([{ color: 'red' }, { color: '#12345678' }, { itemCount: -1 }, { itemCount: 1.5 }, { itemCount: 2 ** 31 }, { uid: 'private' }])(
  'rejects invalid collection metadata %j', fields => {
    expect(collection.safeParse({ ...legacy, ...fields }).success).toBe(false)
  },
)
