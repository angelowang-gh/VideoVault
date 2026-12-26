import type { JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ErrorBoundary } from './error-boundary'

// A render error inside the boundary is logged by React itself; the suite
// silences the console so the expected failure does not look like a broken run.
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

function Boom(): JSX.Element {
  throw new Error('render exploded')
}

describe('ErrorBoundary', () => {
  it('renders its children while nothing fails', () => {
    render(
      <ErrorBoundary>
        <p>the page</p>
      </ErrorBoundary>,
    )
    expect(screen.getByText('the page')).toBeInTheDocument()
  })

  it('replaces the page with a reloadable error screen', () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    )

    expect(screen.getByText('Something went wrong while rendering this page.')).toBeInTheDocument()
    expect(screen.getByText('render exploded')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  })

  it('reloads the page when the reader asks for it', async () => {
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, reload },
    })

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    )

    screen.getByRole('button', { name: 'Reload' }).click()
    expect(reload).toHaveBeenCalled()
  })
})
