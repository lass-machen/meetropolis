import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { GameCanvas } from './GameCanvas';

afterEach(cleanup);

describe('GameCanvas', () => {
  it('can toggle DND after game initialization clears the Phaser container', () => {
    const containerRef = { current: document.createElement('div') };
    const { rerender } = render(<GameCanvas containerRef={containerRef} positionReady avDnd />);
    expect(screen.getByRole('presentation', { hidden: true })).toBeVisible();
    containerRef.current.appendChild(document.createElement('canvas'));

    // Mirror clearContainer during game initialization and cleanup.
    const el = containerRef.current;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }

    expect(() => {
      rerender(<GameCanvas containerRef={containerRef} positionReady avDnd={false} />);
    }).not.toThrow();
    expect(screen.queryByRole('presentation', { hidden: true })).toBeNull();

    rerender(<GameCanvas containerRef={containerRef} positionReady avDnd />);
    expect(screen.getByRole('presentation', { hidden: true })).toBeVisible();
  });

  it.each(['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'wheel'])(
    'blocks %s events from reaching the game or bubbling outside DND',
    (type) => {
      const containerRef = { current: document.createElement('div') };
      const onGameInput = vi.fn();
      const onOutsideInput = vi.fn();
      render(
        <div
          role="none"
          onClick={onOutsideInput}
          onMouseDown={onOutsideInput}
          onMouseUp={onOutsideInput}
          onPointerDown={onOutsideInput}
          onPointerUp={onOutsideInput}
          onWheel={onOutsideInput}
        >
          <GameCanvas containerRef={containerRef} positionReady avDnd />
        </div>,
      );
      containerRef.current.addEventListener(type, onGameInput);

      fireEvent(
        screen.getByRole('presentation', { hidden: true }),
        new Event(type, { bubbles: true, cancelable: true }),
      );

      expect(onGameInput).not.toHaveBeenCalled();
      expect(onOutsideInput).not.toHaveBeenCalled();
    },
  );

  it('prevents the context menu on the game and the DND overlay', () => {
    const containerRef = { current: document.createElement('div') };
    render(<GameCanvas containerRef={containerRef} positionReady avDnd />);

    expect(fireEvent.contextMenu(containerRef.current)).toBe(false);
    expect(fireEvent.contextMenu(screen.getByRole('presentation', { hidden: true }))).toBe(false);
  });
});
