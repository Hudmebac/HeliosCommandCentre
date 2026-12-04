/* Finding and publishing the YouTube export folder.
   The export folder is read-only: finding sets where the Watched page reads;
   publishing writes watched-list.json and watched-list.html into a folder the
   owner defines, then the main process reads both files back so a failed write
   is reported rather than assumed. */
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
  const search = textInput('', { type: 'search', placeholder: 'Search folders…', 'aria-label': 'Search folders' });
  const status = h('div', { class: 'hint' }, 'Searching your home folder for watch exports…');
  const list = h('div', {
    class: 'stack',
    style: { gap: '4px', 'max-height': '320px', 'overflow-y': 'auto' },
  });
  const runButton = h('button', { class: 'primary' }, 'Search');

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
          'Search folders',
          search,
          'Searches a few folders deep under your home folder for watch-history.html or .json. Type part of a name to narrow the list, then use the folder it finds.'
        )
      ),
      h('div', { style: { display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' } }, runButton, status),
      list
    ),
    footer: null,
  });

  function row(folder) {
    return h(
      'div',
      { class: 'kv' },
      h(
        'span',
        { class: 'stack', style: { gap: '1px' } },
        h('strong', null, folder.name),
        mono(folder.path)
      ),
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
    status.textContent = `${found.count} folder${found.count === 1 ? '' : 's'} with a watch export in ${found.root}${
      found.truncated ? ` · stopped at the first ${found.count}` : ''
    }`;
    list.replaceChildren(
      ...(found.folders.length
        ? found.folders.map(row)
        : [h('div', { class: 'hint' }, 'No watch-history.html or .json was found. Extract the Takeout archive first, then search again.')])
    );
  }

  async function run() {
    runButton.disabled = true;
    status.textContent = 'Searching under your home folder…';
    list.replaceChildren();
    try {
      draw(await api.watched.folders({ query: search.value.trim() }));
    } catch (error) {
      status.textContent = error.message;
      list.replaceChildren();
    } finally {
      runButton.disabled = false;
    }
  }

  runButton.addEventListener('click', run);
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    run();
  });
  run();
}

export function openWatchedPublisher() {
  const dir = textInput((App.state.ui && App.state.ui.watchedPublishDir) || '', {
    placeholder: 'C:\\Users\\you\\Documents\\Helios watch list',
    'aria-label': 'Publish folder',
  });
  const status = h('div', { class: 'hint' }, 'Nothing has been published yet.');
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
          'Two files: watched-list.json (every entry, day and channel) and watched-list.html (a page you can open in any browser). The export folder itself is only ever read.'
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
