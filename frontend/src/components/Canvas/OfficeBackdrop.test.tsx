import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import OfficeBackdrop from './OfficeBackdrop';

describe('OfficeBackdrop', () => {
  it('renders one decorative office shell without creating workflow nodes', () => {
    const markup = renderToStaticMarkup(<OfficeBackdrop />);

    expect(markup).toContain('aria-hidden="true"');
    expect((markup.match(/class="office-backdrop__window"/g) ?? [])).toHaveLength(6);
    expect((markup.match(/class="office-backdrop__divider"/g) ?? [])).toHaveLength(5);
    expect(markup).toContain('office-backdrop__meeting-table');
    expect(markup).not.toContain('react-flow__node');
    expect(markup).not.toContain('role="button"');
  });
});
