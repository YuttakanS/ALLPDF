import { test, expect, type Page } from '@playwright/test';
import { th } from '../../src/app/i18n/th';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H1b: opening files from the start screen — drop zone, password dialog,
 * error messages. The protected PDF is generated here with MuPDF (no binary fixture).
 * Runs against the production build; the UI language is Thai by default.
 */
const PASSWORD = 'รหัส-Open-2026';
const lockedPdf = () =>
  createSyntheticPdf({ pageCount: 2, content: true, seed: 41, password: PASSWORD });
const plainPdf = (pageCount: number, seed: number) =>
  createSyntheticPdf({ pageCount, content: true, seed });

async function chooseFile(
  page: Page,
  name: string,
  bytes: ArrayBuffer | Uint8Array,
  mimeType = 'application/pdf'
) {
  await page
    .getByTestId('file-input')
    .setInputFiles({ name, mimeType, buffer: Buffer.from(bytes as ArrayBuffer) });
}

/**
 * Where a synthetic drag goes: a CSS selector, or a point in the window. For a point
 * the events go to `document.elementFromPoint`, the element a real drop lands on
 * (H1b.1: a full-screen dialog backdrop covers the start screen).
 */
type DropTarget = string | { x: number; y: number } | 'center';

/** Drag data for a link or text drag (no files). */
type DragData = Record<string, string>;

/**
 * Dispatches dragenter/dragover/drop at `where`; returns which defaults were cancelled
 * and which element got the events.
 */
async function dispatchDrag(
  page: Page,
  where: DropTarget,
  files: Array<{ name: string; type: string; bytes: ArrayBuffer | Uint8Array }>,
  data: DragData = {}
): Promise<{ dragover: boolean; drop: boolean; target: string }> {
  const payload = files.map((f) => ({
    name: f.name,
    type: f.type,
    b64: Buffer.from(f.bytes as ArrayBuffer).toString('base64'),
  }));
  return page.evaluate(
    ({ where, payload, data }) => {
      const dt = new DataTransfer();
      for (const f of payload) {
        const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
        dt.items.add(new File([bytes], f.name, { type: f.type }));
      }
      for (const [type, value] of Object.entries(data)) dt.setData(type, value);
      let target: Element;
      let point = { x: 0, y: 0 };
      if (typeof where === 'string' && where !== 'center') {
        target = document.querySelector(where)!;
        const r = target.getBoundingClientRect();
        point = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      } else {
        point = where === 'center' ? { x: innerWidth / 2, y: innerHeight / 2 } : where;
        target = document.elementFromPoint(point.x, point.y)!;
      }
      const init = {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: point.x,
        clientY: point.y,
      };
      target.dispatchEvent(new DragEvent('dragenter', init));
      const over = new DragEvent('dragover', init);
      target.dispatchEvent(over);
      const drop = new DragEvent('drop', init);
      target.dispatchEvent(drop);
      const el = target as HTMLElement;
      return {
        dragover: over.defaultPrevented,
        drop: drop.defaultPrevented,
        target: el.dataset.testid ?? el.tagName,
      };
    },
    { where, payload, data }
  );
}

/** Dispatches a file drop on `where`; returns whether the drop's default action was cancelled. */
async function dropFiles(
  page: Page,
  where: DropTarget,
  files: Array<{ name: string; type: string; bytes: ArrayBuffer | Uint8Array }>
): Promise<boolean> {
  return (await dispatchDrag(page, where, files)).drop;
}

/** True when the focused element is inside the open dialog. */
const focusInDialog = (page: Page) =>
  page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    return !!d && d.contains(document.activeElement);
  });

const pageCount = (page: Page) => page.getByTestId('page-count');
const dialog = (page: Page) => page.getByRole('dialog', { name: th['password.title'] });

test.describe('H1b: open flow', () => {
  test('protected file: wrong password -> message and retry, right password -> opens', async ({
    page,
  }) => {
    const consoleText: string[] = [];
    page.on('console', (m) => consoleText.push(m.text()));
    const chunkRequests: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('PasswordDialog')) chunkRequests.push(r.url());
    });

    await page.goto('/');
    await page.getByTestId('drop-zone').waitFor();
    expect(chunkRequests).toHaveLength(0); // the dialog is not loaded up front

    await chooseFile(page, 'ล็อก.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    expect(chunkRequests.length).toBe(1);
    const input = page.getByTestId('password-input');
    await expect(input).toBeFocused();
    await expect(page.getByLabel(th['password.label'], { exact: true })).toBeFocused();
    await expect(dialog(page)).toContainText('ล็อก.pdf');

    await input.fill('wrong password');
    await input.press('Enter');
    await expect(page.getByTestId('password-error')).toHaveText(th['error.WrongPassword']);
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();

    await input.fill(PASSWORD);
    await input.press('Enter');
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('doc-manager')).toContainText('ล็อก.pdf');

    // The password is not shown, stored or logged anywhere the page can read
    expect(await page.content()).not.toContain(PASSWORD);
    const storage = await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage })
    );
    expect(storage).not.toContain(PASSWORD);
    expect(consoleText.join('\n')).not.toContain(PASSWORD);
  });

  test('protected file: Escape cancels back to the empty start screen', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    await expect(page.getByTestId('error-toast')).toHaveCount(0);
  });

  test('protected file while a document is open: Cancel keeps the open document', async ({
    page,
  }) => {
    await page.goto('/');
    await chooseFile(page, 'open.pdf', plainPdf(3, 42));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });

    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('password-cancel').click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(pageCount(page)).toHaveText('/ 3');
    await expect(page.getByTestId('doc-manager')).toContainText('open.pdf');
  });

  test('a file dropped while the password dialog is open wins', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });

    // H1b.1: the drop lands where the user releases it: the dialog in the middle of
    // the screen (its backdrop covers the start screen), not the drop zone underneath
    const res = await dispatchDrag(page, 'center', [
      { name: 'dropped.pdf', type: 'application/pdf', bytes: plainPdf(4, 43) },
    ]);
    expect(res.drop).toBe(true);
    await expect(pageCount(page)).toHaveText('/ 4', { timeout: 15_000 });
    await expect(dialog(page)).toHaveCount(0);
  });

  test('H1b.1: a file dropped on the dialog backdrop (outside the box) also wins', async ({
    page,
  }) => {
    await page.goto('/');
    await chooseFile(page, 'open.pdf', plainPdf(3, 50));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });

    const size = page.viewportSize()!;
    const res = await dispatchDrag(page, { x: 12, y: size.height - 12 }, [
      { name: 'corner.pdf', type: 'application/pdf', bytes: plainPdf(5, 51) },
    ]);
    expect(res.target).toBe('password-dialog-backdrop');
    await expect(pageCount(page)).toHaveText('/ 5', { timeout: 15_000 });
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('doc-manager')).toContainText('corner.pdf');
  });

  test('H1b.1: focus stays in the password dialog and returns to the control that had it', async ({
    page,
  }) => {
    await page.goto('/');
    // H5: the Open button (the demo button exists in the dev server only)
    const before = page.getByTestId('upload-btn');
    await before.focus();
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('password-input')).toBeFocused();
    await expect(page.getByTestId('password-input')).toHaveAttribute(
      'autocomplete',
      'new-password'
    );

    const outside: string[] = [];
    for (const key of [...Array(10).fill('Tab'), ...Array(10).fill('Shift+Tab')] as string[]) {
      await page.keyboard.press(key);
      if (!(await focusInDialog(page))) {
        outside.push(
          `${key}: ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 60))}`
        );
      }
    }
    expect(outside).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(before).toBeFocused();
  });

  /** A 3-page document is open and the password dialog of a second file is showing. */
  async function documentBehindDialog(page: Page, seed: number) {
    await page.goto('/');
    await chooseFile(page, 'open.pdf', plainPdf(3, seed));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
  }

  test('H1b.1: viewer shortcuts do nothing while the password dialog is open', async ({ page }) => {
    await documentBehindDialog(page, 52);
    // Focus away from the password field (click the title), then Delete
    await dialog(page).getByRole('heading').click();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Delete');
    await expect(dialog(page)).toBeVisible();
    await expect(pageCount(page)).toHaveText('/ 3');
  });

  test('H1b.1: viewer shortcuts do nothing while a password is being checked', async ({ page }) => {
    await documentBehindDialog(page, 55);
    // While a (wrong) password is being checked the field is disabled; Delete then
    const input = page.getByTestId('password-input');
    await input.fill('not the password');
    const pressedWhileChecking = await page.evaluate(async () => {
      const field = document.querySelector('[data-testid="password-input"]') as HTMLInputElement;
      // Resolves as soon as React disables the field (the check has started)
      const disabled = new Promise<void>((resolve) => {
        const watch = new MutationObserver(() => {
          if (field.disabled) {
            watch.disconnect();
            resolve();
          }
        });
        watch.observe(field, { attributes: true, attributeFilter: ['disabled'] });
      });
      (document.querySelector('[data-testid="password-submit"]') as HTMLButtonElement).click();
      await disabled;
      const target = document.activeElement ?? document.body;
      for (const key of ['Delete', 'Backspace']) {
        target.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      }
      return field.disabled; // still checking when the keys arrived
    });
    expect(pressedWhileChecking).toBe(true);
    await expect(page.getByTestId('password-error')).toBeVisible({ timeout: 15_000 });
    await expect(pageCount(page)).toHaveText('/ 3');
  });

  test('H1b.1: a PDF named "report" with no MIME type opens when dropped', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    await dispatchDrag(page, 'center', [{ name: 'report', type: '', bytes: plainPdf(2, 53) }]);
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    await expect(page.getByTestId('open-notice')).toHaveCount(0);
  });

  test('H1b.1: a link or text dragged onto the page does not navigate away', async ({ page }) => {
    await page.goto('/');
    const url = page.url();
    const link = { 'text/uri-list': 'https://example.com/', 'text/plain': 'https://example.com/' };
    const text = { 'text/plain': 'some text' };
    for (const where of ['header', 'center'] as const) {
      for (const data of [link, text]) {
        const res = await dispatchDrag(page, where, [], data);
        expect({ where, data, ...res }).toMatchObject({ dragover: true, drop: true });
      }
    }
    await chooseFile(page, 'open.pdf', plainPdf(2, 54));
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    for (const where of ['header', 'center'] as const) {
      const res = await dispatchDrag(page, where, [], link);
      expect({ where, ...res }).toMatchObject({ dragover: true, drop: true });
    }
    await expect(pageCount(page)).toHaveText('/ 2');
    expect(page.url()).toBe(url);
  });

  test('dropping a file that is not a PDF shows a message and keeps the page', async ({ page }) => {
    await page.goto('/');
    const url = page.url();
    const handled = await dropFiles(page, '[data-testid="drop-zone"]', [
      { name: 'notes.txt', type: 'text/plain', bytes: new TextEncoder().encode('hello') },
    ]);
    expect(handled).toBe(true);
    await expect(page.getByTestId('open-notice')).toHaveText(new RegExp(th['open.notPdf']));
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    expect(page.url()).toBe(url);
  });

  test('a file dropped outside a drop target is blocked, so the browser does not open it', async ({
    page,
  }) => {
    await page.goto('/');
    const url = page.url();
    const blocked = await dropFiles(page, 'header', [
      { name: 'x.pdf', type: 'application/pdf', bytes: plainPdf(1, 44) },
    ]);
    expect(blocked).toBe(true);
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    expect(page.url()).toBe(url);

    // Same with a document open (drop on the toolbar, which is not a drop target)
    await chooseFile(page, 'open.pdf', plainPdf(2, 45));
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    expect(
      await dropFiles(page, 'header', [
        { name: 'y.pdf', type: 'application/pdf', bytes: plainPdf(1, 46) },
      ])
    ).toBe(true);
    await expect(pageCount(page)).toHaveText('/ 2');
    expect(page.url()).toBe(url);
  });

  test('several files dropped: the first PDF opens and the others are named in a notice', async ({
    page,
  }) => {
    await page.goto('/');
    await dropFiles(page, '[data-testid="drop-zone"]', [
      { name: 'readme.txt', type: 'text/plain', bytes: new TextEncoder().encode('x') },
      { name: 'first.pdf', type: 'application/pdf', bytes: plainPdf(3, 47) },
      { name: 'second.pdf', type: 'application/pdf', bytes: plainPdf(5, 48) },
    ]);
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await expect(page.getByTestId('doc-manager')).toContainText('first.pdf');
    await expect(page.getByTestId('open-notice')).toContainText(
      th['open.extraFilesIgnored'].replace('{name}', 'first.pdf').replace('{count}', '2')
    );
  });

  test('a broken file shows a localized error and keeps the open document', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'good.pdf', plainPdf(3, 49));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });

    await chooseFile(page, 'broken.pdf', new TextEncoder().encode('this file is not a pdf at all'));
    await expect(page.getByTestId('error-toast')).toHaveText(th['error.CorruptFile'], {
      timeout: 15_000,
    });
    await expect(pageCount(page)).toHaveText('/ 3');
  });
});
