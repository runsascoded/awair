import { describe, expect, it } from 'vitest'
import { deviceIdsParam } from '../urlParams'
import type { Device } from '../../types/awair'

const DEVICES: Device[] = [
  { deviceId: 17617, name: 'Gym', deviceType: 'awair-element' },
  { deviceId: 136824, name: 'Desk', deviceType: 'awair-element' },
  { deviceId: 137496, name: 'BR', deviceType: 'awair-element' },
  { deviceId: 137506, name: 'RT BR', deviceType: 'awair-element' },
]
const param = deviceIdsParam(DEVICES)

describe('deviceIdsParam', () => {
  it('encodes names lowercased, without spaces; the default device as a leading space', () => {
    expect([[17617], [137496], [17617, 137506], [136824, 137506]].map(ids => param.encode(ids))).toEqual([undefined, 'br', ' rtbr', 'desk rtbr'])
  })
  it('decodes what it encodes, including a name with a space', () => {
    const selections = [[17617], [137496], [137506], [17617, 137506], [136824, 137506], [17617, 136824, 137496, 137506]]
    expect(selections.map(ids => param.decode(param.encode(ids)))).toEqual(selections)
  })
  it('splits patterns on a space: `rt br` is RT BR (a substring) and BR (exact)', () => {
    expect(param.decode('rt br')).toEqual([137506, 137496])
  })
})
