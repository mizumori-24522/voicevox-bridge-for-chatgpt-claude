import { describe, expect, it } from 'vitest';
import { ChatGptAdapter } from '../../src/sites/chatgpt';

describe('ChatGptAdapter.getVisibleAssistantMessages', () => {
  it('reads rendered answers from the supplied document in order using stable IDs', () => {
    const frame = document.implementation.createHTMLDocument();
    const turnId = '0cc6ca70-31ae-49a8-8119-a04a0b202811';
    frame.body.innerHTML = `
      <main>
        <div data-content-search-unit-key="a:0:user">質問</div>
        <div data-content-search-unit-key="a:2:assistant" data-chatgpt-search-message-ids="answer-1 extra-id">
          <h6 class="sr-only">ChatGPT の発言:</h6>
          <div data-markdown-text-style="assistant-message">最初の回答</div>
        </div>
        <div data-content-search-unit-key="b:2:assistant">
          <div data-chatgpt-selection-message-id="answer-2">
            <div data-markdown-text-style="assistant-message">次の回答</div>
          </div>
        </div>
        <div data-content-search-turn-key="fallback-turn-2">
          <div data-content-search-unit-key="fallback-turn-2:2:assistant">
            <div data-markdown-text-style="assistant-message">仮のターン</div>
          </div>
        </div>
        <div data-content-search-turn-key="${turnId}">
          <div data-content-search-unit-key="${turnId}:2:assistant">
            <div data-markdown-text-style="assistant-message">確定したターン</div>
          </div>
        </div>
        <div data-content-search-unit-key="c:2:assistant" data-chatgpt-search-message-ids="empty">
          <div data-markdown-text-style="assistant-message"></div>
        </div>
      </main>`;

    const adapter = new ChatGptAdapter(frame);
    const messages = adapter.getVisibleAssistantMessages();
    expect(adapter.getObserverRoot()).toBe(frame.querySelector('main'));
    expect(messages.map(({ id, content }) => [id, content.textContent])).toEqual([
      ['msg:answer-1', '最初の回答'],
      ['msg:answer-2', '次の回答'],
      [`turn:${turnId}`, '確定したターン'],
    ]);
  });

  it('uses legacy turn or message IDs and ignores positional IDs', () => {
    const frame = document.implementation.createHTMLDocument();
    frame.body.innerHTML = `
      <section data-turn="assistant" data-turn-id="turn-1">
        <div data-message-author-role="assistant" data-message-id="answer-1">
          <div class="markdown">ターン ID がある回答</div>
        </div>
      </section>
      <section data-turn="assistant">
        <div data-message-author-role="assistant" data-message-id="answer-2">
          <div class="markdown">メッセージ ID がある回答</div>
        </div>
      </section>
      <section data-turn="assistant" data-testid="conversation-turn-3">
        <div data-message-author-role="assistant">
          <div class="markdown">安定した ID のない回答</div>
        </div>
      </section>`;

    const adapter = new ChatGptAdapter(frame);
    expect(adapter.getVisibleAssistantMessages().map(({ id }) => id)).toEqual(['turn:turn-1', 'msg:answer-2']);
    expect(adapter.getLatestAssistantMessage()?.id).toBe(':conversation-turn-3');
  });
});
