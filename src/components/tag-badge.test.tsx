import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ColorPicker, TagBadge, getTagColorStyle } from './tag-badge'

describe('TagBadge', () => {
  it('shows the tag name', () => {
    render(<TagBadge name="Favourites" color="red" />)
    expect(screen.getByText('Favourites')).toBeInTheDocument()
  })

  it('paints the badge with the colour palette entry', () => {
    render(<TagBadge name="Drama" color="blue" />)
    const badge = screen.getByText('Drama').closest('span')
    expect(badge?.getAttribute('style')).toContain('--tag-blue')
  })

  it('falls back to a palette colour for an unknown one', () => {
    render(<TagBadge name="Odd" color="chartreuse" />)
    const badge = screen.getByText('Odd').closest('span')
    expect(badge?.getAttribute('style')).toContain('--tag-')
  })

  it('calls onClick when the badge is pressed', async () => {
    const onClick = vi.fn()
    render(<TagBadge name="Drama" color="red" onClick={onClick} />)

    await userEvent.click(screen.getByText('Drama'))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('removes the tag without triggering the badge click', async () => {
    const onRemove = vi.fn()
    const onClick = vi.fn()
    render(<TagBadge name="Drama" color="red" removable onRemove={onRemove} onClick={onClick} />)

    await userEvent.click(screen.getByRole('button', { name: '×' }))
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('hides the remove button when it has no handler', () => {
    render(<TagBadge name="Drama" color="red" removable />)
    expect(screen.queryByRole('button', { name: '×' })).not.toBeInTheDocument()
  })

  it('marks a selected badge as pressed', () => {
    render(<TagBadge name="Drama" color="red" selected />)
    const badge = screen.getByText('Drama').closest('span')
    expect(badge?.className).toContain('ring-1')
  })
})

describe('getTagColorStyle', () => {
  it('returns a style object for a known colour', () => {
    const style = getTagColorStyle('green')
    expect(style.backgroundColor).toContain('--tag-green')
    expect(style.color).toContain('--tag-green')
  })

  it('returns an empty object for an unknown colour', () => {
    expect(getTagColorStyle('nope')).toEqual({})
  })
})

describe('ColorPicker', () => {
  it('marks the current colour as pressed', () => {
    render(<ColorPicker value="teal" onChange={() => {}} />)
    expect(screen.getByRole('button', { name: 'teal' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'red' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('reports the picked colour', async () => {
    const onChange = vi.fn()
    render(<ColorPicker value="teal" onChange={onChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'purple' }))
    expect(onChange).toHaveBeenCalledWith('purple')
  })
})
