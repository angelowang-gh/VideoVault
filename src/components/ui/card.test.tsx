import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './card'

// The card primitives are pure markup wrappers: they carry the layout classes
// and forward their refs, so a regression here breaks every panel that uses
// them. The assertions stay on structure and class names, not on snapshots.
describe('card primitives', () => {
  it('renders every part of a card', () => {
    render(
      <Card>
        <CardHeader>
          <CardTitle>Library stats</CardTitle>
          <CardDescription>Everything the server knows</CardDescription>
        </CardHeader>
        <CardContent>
          <p>42 videos</p>
        </CardContent>
        <CardFooter>
          <span>updated just now</span>
        </CardFooter>
      </Card>,
    )

    expect(screen.getByRole('heading', { name: 'Library stats' })).toBeInTheDocument()
    expect(screen.getByText('Everything the server knows')).toBeInTheDocument()
    expect(screen.getByText('42 videos')).toBeInTheDocument()
    expect(screen.getByText('updated just now')).toBeInTheDocument()
  })

  it('keeps the card title a heading and the description a paragraph', () => {
    render(
      <Card>
        <CardHeader>
          <CardTitle>Title</CardTitle>
          <CardDescription>Description</CardDescription>
        </CardHeader>
      </Card>,
    )

    expect(screen.getByRole('heading', { name: 'Title', level: 3 })).toBeInTheDocument()
    expect(screen.getByText('Description').tagName).toBe('P')
  })

  it('merges a caller class name into the base styles', () => {
    render(<Card className="custom-card" data-testid="card" />)
    const card = screen.getByTestId('card')
    expect(card.className).toContain('custom-card')
    expect(card.className).toContain('rounded-lg')
  })
})
