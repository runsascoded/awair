import { describe, expect, it } from 'vitest'
import { formatDevices, formatYAxes } from './og-card'
import { decodeYAxes, resolveDevices } from './og-chart'
import type { Device } from '../../src/types/awair'

// `/devices` order: the first is the SPA's default device.
const DEVICES: Device[] = [
  { deviceId: 17617, name: 'Gym', deviceType: 'awair-element' },
  { deviceId: 136824, name: 'Desk', deviceType: 'awair-element' },
  { deviceId: 137496, name: 'BR', deviceType: 'awair-element' },
  { deviceId: 137506, name: 'RT BR', deviceType: 'awair-element' },
]

/** The card's device label for a `d` param, as `URLSearchParams.get` returns it (`+` → space). */
const label = (d: string | null) => formatDevices(resolveDevices(d, DEVICES).map(dev => dev.name))

describe('OG card devices, decoded as the SPA decodes `d`', () => {
  it('no `d`: the default device', () => expect(label(null)).toBe('Gym'))
  it('leading `+`: the default device, then the listed ones', () => expect(label(' br')).toBe('Gym · BR'))
  it('no leading `+`: just the listed ones, by name', () => expect(label('desk rtbr')).toBe('Desk · RT BR'))
  it('numeric IDs', () => expect(label('137506')).toBe('RT BR'))
})

describe('OG card title: the axes drawn, CO₂ replaced by its stand-in', () => {
  const title = (y: string | null) => {
    const { left, right } = decodeYAxes(y)
    return formatYAxes(left.key, right?.key ?? null)
  }
  it('default (temp + CO₂)', () => expect(title(null)).toBe('Temp + Humidity'))
  it('CO₂ + temp', () => expect(title('ct')).toBe('Humidity + Temp'))
  it('no CO₂', () => expect(title('pvaA')).toBe('PM2.5 + VOC'))
  it('one axis', () => expect(title('h')).toBe('Humidity'))
})
