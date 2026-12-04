/* Finding and publishing the YouTube export folder.
   Searching works anywhere: the export folder you have set, the drive it is on
   and your home folder are all searched, and "Search in…" points the search at
   any folder you pick. A Takeout zip is called out, because an unextracted
   archive is the usual reason a folder looks empty.
   The export folder is read-only: publishing writes watched-list.json and
   watched-list.html into a folder you define, and the main process reads both
   files back so a failed write is reported rather than assumed. */
import { h } from './util.js';
import { App } from './state.js';
import { api } from './api.js';
import { toast, field, textInput, openModal } from './ui.js';

async function useFolder(pathText) {
  App.state.ui = await api.ui.update({ watchedDir: pathText });
  document.dispatchEvent(new CustomEvent('helios:rerender'));
}

function mono(text) {
  return h('span', { class: 'hint mono' }, text);
}

export function openWatchedFinder() {
  const current = ((App.state.ui && App.state.ui.watchedDir) || '').trim();
  const searchIn = textInput(current, {
    placeholder: 'Any folder — leave blank for the export folder, its drive and home',
    'aria-label': 'Folder to search in',
  });
  const search = textInput('', { type: 'search', placeholder: 'Folder name contains…', 'aria-label': 'Search folders' });
  const status = h('div', { class: 'hint' }, 'Searching…');
  const list = h('div', {
    class: 'stack',
    style: { gap: '4px', 'max-height': '300px', 'overflow-y': 'auto' },
  });
  const runButton = h('button', { class: 'primary' }, 'Search');
  const chooseButton = h('button', { class: 'ghost' }, 'Search in…');

  const dialog = openModal({
    title: 'Find the YouTube export folder',
    wide: true,
    body: h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'field-grid' },
        field(
          'Search in',
          searchIn,
          'Leave this blank to search the export folder you have set, the drive it is on and your home folder. Use Search in… to search any other drive.'
        )
      ),
      h(
        'div',
        { class: 'field-grid' },
        field('Folder name contains', search, 'Optional: type part of a folder name to narrow the list.')
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
        runButton,
        chooseButton,
        status
      ),
      list
    ),
    footer: null,
  });

  function folderRow(folder) {
    return h(
      'div',
      { class: 'kv' },
      h('span', { class: 'stack', style: { gap: '1px' } }, h('strong', null, folder.name), mono(folder.path)),
      h(
        'button',
        {
          class: 'small',
          onclick: async () => {
            try {
              await useFolder(folder.path);
              toast(`Watched now reads ${folder.path}`, 'ok');
              dialog.close();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Use this folder'
      )
    );
  }

  function draw(found) {
    if (!found || !found.ok) {
      status.textContent = (found && found.error) || 'The folder search failed.';
      list.replaceChildren();
      return;
    }
    const roots = (found.roots && found.roots.length ? found.roots : [found.root]).filter(Boolean);
    status.textContent = `${found.count} folder${found.count === 1 ? '' : 's'} with an extracted export · searched ${
      roots.join(' · ') || '—'
    }${found.truncated ? ' · stopped at the time limit, narrow it with a folder name or Search in' : ''}`;

    const rows = found.folders.map(folderRow);
    if (!rows.length) {
      rows.push(
        h(
          'div',
          { class: 'hint' },
          'No watch-history.html or .json was found. If the Takeout archive is still a .zip, extract it first (right-click › Extract All).'
        )
      );
    }
    for (const archive of found.archives || []) {
      rows.push(
        h(
          'div',
          { class: 'kv' },
          h(
            'span',
            { class: 'stack', style: { gap: '1px' } },
            h('strong', null, `${archive.name} · not extracted`),
            mono(archive.path)
          ),
          h(
            'button',
            {
              class: 'small',
              onclick: async () => {
                try {
                  searchIn.value = archive.path.replace(/[\\/][^\\/]+$/, '');
                  await run();
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Search its folder'
          )
        )
      );
    }
    list.replaceChildren(...rows);
  }

  async function run() {
    runButton.disabled = true;
    chooseButton.disabled = true;
    status.textContent = 'Searching…';
    list.replaceChildren();
    try {
      draw(
        await api.watched.folders({
          root: searchIn.value.trim(),
          query: search.value.trim(),
          around: current,
        })
      );
    } catch (error) {
      status.textContent = error.message;
      list.replaceChildren();
    } finally {
      runButton.disabled = false;
      chooseButton.disabled = false;
    }
  }

  chooseButton.addEventListener('click', async () => {
    try {
      const picked = await api.watched.choose();
      if (!picked || !picked.ok) return;
      searchIn.value = picked.dir;
      await run();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  runButton.addEventListener('click', run);
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    run();
  });
  run();
}

export function openWatchedPublisher() {
  const dir = textInput('', {
    placeholder: 'C:\\Users\\you\\Documents\\Helios watch list',
    'aria-label': 'Publish folder',
  });
  const status = h('div', { class: 'hint' }, 'Reading the publish folder…');
  const publishButton = h('button', { class: 'primary' }, 'Publish');
  const chooseButton = h('button', { class: 'ghost' }, 'Choose folder…');

  openModal({
    title: 'Publish the watch list',
    body: h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'field-grid' },
        field(
          'Folder to write into',
          dir,
          'Two files: watched-list.json (every entry, day and channel) and watched-list.html (a page you can open in any browser). A new folder is created if it does not exist. The export folder is only ever read.'
        )
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
        publishButton,
        chooseButton,
        status
      )
    ),
    footer: null,
  });

  /* The remembered folder is only used while it still exists: a temp folder
     from a previous run must not come back as the default. */
  api.watched
    .dirs()
    .then((dirs) => {
      if (!dirs) return;
      dir.value = dirs.publishDir || '';
      const watched = dirs.watchedDir || '';
      if (watched && !dir.value) dir.placeholder = `${watched}\\Published`;
      status.textContent = dirs.cleared
        ? 'The last publish folder no longer exists, so it has been cleared. Choose a folder.'
        : dir.value
          ? `Last published into ${dir.value}.`
          : 'Nothing has been published yet.';
    })
    .catch(() => {
      status.textContent = 'Nothing has been published yet.';
    });

  chooseButton.addEventListener('click', async () => {
    try {
      const picked = await api.watched.choose();
      if (picked && picked.ok) dir.value = picked.dir;
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  publishButton.addEventListener('click', async () => {
    publishButton.disabled = true;
    status.textContent = 'Reading the export and writing the files…';
    try {
      const result = await api.watched.publish({ dir: dir.value.trim() });
      if (!result.ok) {
        status.textContent = `${result.error}${result.hint ? ` ${result.hint}` : ''}`;
        return;
      }
      App.state.ui = await api.ui.update({ watchedPublishDir: result.dir });
      status.textContent = `${result.count} videos and ${result.days} days written to ${result.dir} · read back and verified`;
      toast(`Published ${result.count} videos to ${result.dir}`, 'ok');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      publishButton.disabled = false;
    }
  });
}
