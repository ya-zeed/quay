import { Component } from 'react';

// Keeps one broken part of the screen from blanking the whole page.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Quay screen error:', error, info?.componentStack);
  }

  componentDidUpdate(prev) {
    // A different service or screen gets a fresh start.
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { area = 'This screen', compact } = this.props;
    return (
      <div className={compact ? 'crash crash-compact' : 'crash'} role="alert">
        <h2>{area} hit an error</h2>
        <p>Your canvas is saved. Nothing was changed in Docker.</p>
        <p className="mono crash-detail">{String(error?.message || error)}</p>
        <div className="btn-row">
          <button type="button" className="btn btn-primary" onClick={() => this.setState({ error: null })}>Show it again</button>
          <button type="button" className="btn" onClick={() => window.location.reload()}>Reload the page</button>
        </div>
      </div>
    );
  }
}
