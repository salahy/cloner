import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Short label for where the boundary sits (shown in the fallback heading). */
  scope?: string;
  /** Changing this value resets the boundary (e.g. the active nav section). */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
  prevResetKey?: string;
}

function isChunkLoadError(error: Error): boolean {
  const text = `${error.name} ${error.message}`;
  return /ChunkLoadError|Loading chunk|dynamically imported module|Importing a module script failed|Failed to fetch dynamically/i.test(
    text
  );
}

/**
 * Catches render errors and failed lazy-chunk loads (e.g. stale asset hashes after a
 * deploy) so a single broken view never blanks the whole Echoform shell.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, prevResetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState
  ): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { error: null, prevResetKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Echoform] UI error captured by boundary', error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    window.location.reload();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const chunkError = isChunkLoadError(error);
    return (
      <div className="panel" role="alert">
        <div className="empty-state">
          <h3>
            {chunkError
              ? 'A newer version of Echoform is available'
              : `Something went wrong${this.props.scope ? ` in ${this.props.scope}` : ''}`}
          </h3>
          <p>
            {chunkError
              ? 'This module could not be loaded, usually because the app was updated. Reload to continue.'
              : 'This view hit an unexpected error. Your other work is unaffected. Try again, or reload the page.'}
          </p>
          <div className="stage-actions" style={{ justifyContent: 'center' }}>
            {!chunkError && (
              <button type="button" className="btn btn-sm" onClick={this.handleRetry}>
                Try again
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ready" onClick={this.handleReload}>
              Reload page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
