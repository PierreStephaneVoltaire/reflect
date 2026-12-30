const form = document.querySelector('#reading-form');
const questionField = document.querySelector('#question');
const counter = document.querySelector('#char-count');
const button = document.querySelector('#draw-button');
const statusLine = document.querySelector('#status');
const result = document.querySelector('#result');
let savedDraw = null;

questionField.addEventListener('input', () => { counter.textContent = `${questionField.value.length} / 3000`; });

async function postJson(path, payload) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function render(draw) {
  result.replaceChildren();
  result.hidden = false;
  const heading = element('div', 'spread-heading');
  heading.append(element('p', 'eyebrow', draw.spread.name.toUpperCase()));
  heading.append(element('h2', '', 'Your cards'));
  result.append(heading, element('p', 'question-repeat', `“${draw.question}”`));
  if (draw.topicId) {
    const topicRow = element('p', 'topic-link');
    topicRow.append(element('span', '', `Reading topic: ${draw.topicId} `));
    if (typeof draw.topicUrl === 'string') {
      try {
        const url = new URL(draw.topicUrl, window.location.origin);
        if (['https:', 'http:'].includes(url.protocol)) {
          const link = element('a', '', 'Open in LobeHub');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          topicRow.append(link);
        }
      } catch { /* Hide invalid topic URLs; the ID remains visible as text. */ }
    }
    result.append(topicRow);
  }
  const grid = element('div', 'draw-grid');
  for (const card of draw.cards) {
    const item = element('article', 'draw-card');
    item.append(element('p', 'card-position', card.position));
    item.append(element('p', 'card-glyph', '✳'));
    item.append(element('h3', 'card-name', card.card));
    item.append(element('p', 'orientation', card.orientation));
    item.append(element('p', 'card-meaning', card.meaning));
    grid.append(item);
  }
  result.append(grid);
  if (draw.reading) {
    const panel = element('section', 'reading-panel');
    panel.append(element('h3', '', 'A reading for your question'));
    panel.append(element('p', 'reading-text', draw.reading));
    result.append(panel);
  } else {
    const retry = element('div', 'retry-row');
    retry.append(element('p', '', draw.interpretationError || 'Your cards are ready. The interpretation can be retried with this same draw.'));
    const retryButton = element('button', '', 'Retry interpretation');
    retryButton.type = 'button';
    retryButton.addEventListener('click', retryInterpretation);
    retry.append(retryButton);
    result.append(retry);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const question = questionField.value.trim();
  if (!question) { questionField.focus(); return; }
  savedDraw = null;
  button.disabled = true;
  statusLine.textContent = 'Listening to your question and drawing the cards…';
  result.hidden = true;
  try {
    const data = await postJson('/api/reading', { question });
    savedDraw = data;
    render(data);
    statusLine.textContent = data.reading ? 'Your fresh reading is ready.' : 'Your cards are drawn. The interpretation needs another try.';
  } catch (error) {
    statusLine.textContent = error.message;
  } finally { button.disabled = false; }
});

async function retryInterpretation() {
  if (!savedDraw) return;
  const retryButton = result.querySelector('.retry-row button');
  if (retryButton) retryButton.disabled = true;
  statusLine.textContent = 'Asking for an interpretation of the same cards…';
  try {
    const data = await postJson('/api/interpret', { question: savedDraw.question, spreadId: savedDraw.spreadId, cards: savedDraw.cards, topicId: savedDraw.topicId });
    savedDraw = { ...savedDraw, reading: data.reading, interpretationError: null };
    render(savedDraw);
    statusLine.textContent = 'Your reading is ready.';
  } catch (error) {
    savedDraw.interpretationError = error.message;
    render(savedDraw);
    statusLine.textContent = 'The interpretation did not come through. Your card draw is unchanged.';
  }
}
