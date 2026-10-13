// Shared attachment presentation; upload/view authorization remains server-side.
(() => {
  const maximum = 5 * 1024 * 1024;
  const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf' };
  const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function errorFor(file) {
    if (!file) return null;
    if (file.size > maximum) return 'The attachment must be 5 MB or smaller.';
    if (!file.size) return 'The attachment is empty. Choose a JPEG, PNG, or PDF file.';
    const expected = types[file.name.split('.').pop().toLowerCase()];
    if (!expected || (file.type && file.type !== expected && file.type !== 'application/octet-stream')) {
      return 'Unsupported attachment format. Choose a JPEG, PNG, or PDF file.';
    }
    return null;
  }
  function html(attachment) {
    const url = escape(attachment.url), name = escape(attachment.name);
    const image = ['image/jpeg', 'image/png'].includes(attachment.mime_type);
    return `<div class="ticket-attachment">
      ${image ? `<a href="${url}" target="_blank" rel="noopener"><img class="attachment-thumbnail" src="${url}" alt="Attachment: ${name}" loading="lazy" /></a>` : ''}
      <a href="${url}" target="_blank" rel="noopener">${image ? 'View image' : 'Preview PDF'}: ${name}</a>
      <span class="muted attachment-size">${(attachment.size / 1024).toFixed(1)} KB</span>
    </div>`;
  }
  const input = document.querySelector('#ticket-form [name="attachment"]');
  if (input) {
    const preview = document.querySelector('#attachment-preview');
    const error = document.querySelector('#attachment-error');
    let sequence = 0, previewUrl = null;
    function clear() {
      sequence++;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      preview.replaceChildren();
      preview.classList.add('hidden');
      error.classList.add('hidden');
      error.textContent = '';
      input.removeAttribute('aria-invalid');
    }
    input.addEventListener('change', () => {
      clear();
      const file = input.files[0];
      if (!file) return;
      const message = errorFor(file);
      if (message) {
        error.textContent = message;
        error.classList.remove('hidden');
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      const selected = sequence;
      const name = document.createElement('span');
      name.textContent = `${file.name} · ${(file.size / 1024).toFixed(1)} KB`;
      preview.appendChild(name);
      preview.classList.remove('hidden');
      if (file.name.toLowerCase().endsWith('.pdf')) {
        previewUrl = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = previewUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = 'Preview PDF';
        preview.appendChild(link);
      } else {
        const reader = new FileReader();
        reader.onload = () => {
          if (selected !== sequence) return;
          const image = document.createElement('img');
          image.className = 'attachment-thumbnail';
          image.alt = `Preview of ${file.name}`;
          image.src = reader.result;
          preview.prepend(image);
        };
        reader.readAsDataURL(file);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn small ghost';
      remove.textContent = 'Remove attachment';
      remove.addEventListener('click', () => {
        input.value = '';
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      preview.appendChild(remove);
    });
    input.form.addEventListener('reset', clear);
    window.addEventListener('pagehide', clear);
  }
  window.AttachmentUI = { errorFor, html };
})();
