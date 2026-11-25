import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ListManagementSection } from './list-management-section'

const toast = vi.fn()
vi.mock('../ui/toast', () => ({ toast: (...args: unknown[]) => toast(...args) }))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ListManagementSection', () => {
  it('lists the current items', () => {
    render(
      <ListManagementSection
        icon={<span>icon</span>}
        title="Countries"
        description="The list of countries"
        items={['Japan', 'Korea']}
        onUpdate={async () => {}}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Countries' })).toBeInTheDocument()
    expect(screen.getByText('Japan')).toBeInTheDocument()
    expect(screen.getByText('Korea')).toBeInTheDocument()
  })

  it('says so when the list is empty', () => {
    render(
      <ListManagementSection
        icon={<span>icon</span>}
        title="Scenes"
        description="The list of scenes"
        items={[]}
        onUpdate={async () => {}}
      />,
    )
    expect(screen.getByText('No items yet. Add some above.')).toBeInTheDocument()
  })

  it('adds a new item', async () => {
    const onUpdate = vi.fn(async () => {})
    render(
      <ListManagementSection
        icon={<span>icon</span>}
        title="Countries"
        description="The list of countries"
        items={['Japan']}
        onUpdate={onUpdate}
      />,
    )

    const input = screen.getByPlaceholderText('Add new countries item')
    await userEvent.type(input, 'Korea')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(['Japan', 'Korea']))
    expect(toast).toHaveBeenCalledWith('Countries item added', 'success')
  })

  it('refuses an empty or duplicated entry', async () => {
    const onUpdate = vi.fn(async () => {})
    render(
      <ListManagementSection
        icon={<span>icon</span>}
        title="Countries"
        description="The list of countries"
        items={['Japan']}
        onUpdate={onUpdate}
      />,
    )

    const input = screen.getByPlaceholderText('Add new countries item')
    await userEvent.type(input, 'Japan')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onUpdate).not.toHaveBeenCalled()

    await userEvent.clear(input)
    await userEvent.type(input, '   ')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
  })

  it('removes an item', async () => {
    const onUpdate = vi.fn(async () => {})
    render(
      <ListManagementSection
        icon={<span>icon</span>}
        title="Countries"
        description="The list of countries"
        items={['Japan', 'Korea']}
        onUpdate={onUpdate}
      />,
    )

    const chip = screen.getByText('Japan').parentElement!
    await userEvent.click(chip.querySelector('button')!)

    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(['Korea']))
    expect(toast).toHaveBeenCalledWith('Countries item removed', 'info')
  })
})
