import { Copy, FileDown } from 'lucide-react';
import { useStore } from '../store.js';
import { copyText } from '../format.js';
import Dialog from './Dialog.jsx';

const CASTING = `apiVersion: v1alpha1
kind: Installation
metadata:
  name: signoz
spec:
  deployment:
    flavor: compose
    mode: docker
`;

function Command({ text }) {
  const notify = useStore((s) => s.notify);
  return (
    <div className="guide-cmd">
      <pre className="mono">{text}</pre>
      <button type="button" className="icon-btn" title="Copy" onClick={async () => { if (await copyText(text)) notify('Copied.'); }}><Copy size={14} /></button>
    </div>
  );
}

// SigNoz is not one container: it is five services with configuration that SigNoz's own tool
// generates to match the versions it installs. Quay imports that result instead of keeping a
// copy that would fall out of date.
function SigNoz() {
  const openDialog = useStore((s) => s.openDialog);
  return (
    <>
      <p>
        SigNoz stores traces, metrics and logs on your own server. It runs as several containers (ClickHouse, a keeper, PostgreSQL, a collector and SigNoz itself) with
        configuration files that have to match its version, so SigNoz ships a tool, Foundry, that writes the compose file for you. Docker needs at least 4 GB of memory for it.
      </p>
      <ol className="steps guide-steps">
        <li>
          Install Foundry, in a terminal on the machine that will run SigNoz. This is SigNoz's own installer:
          <Command text="curl -fsSL https://signoz.io/foundry.sh | bash" />
        </li>
        <li>
          In an empty folder, save this as <span className="mono">casting.yaml</span>:
          <Command text={CASTING} />
        </li>
        <li>
          Generate the compose file and its configuration:
          <Command text="foundryctl forge -f casting.yaml" />
          It appears in <span className="mono">pours/deployment/compose.yaml</span>.
        </li>
        <li>
          Import that file here, and give Quay the folder it is in so the configuration files are found. SigNoz then sits on the canvas like any other service:
          the page is on port 8080, and apps send OpenTelemetry data to the collector on 4317 and 4318.
        </li>
      </ol>
      <div className="btn-row">
        <button type="button" className="btn btn-primary" onClick={() => openDialog({ type: 'import', initial: 'compose', add: true })}><FileDown size={15} />Import the generated file</button>
      </div>
      <p className="field-hint">
        After the import, open one of your NestJS or Node services, go to Manage, and choose “Send to” the SigNoz collector. Quay sets the OpenTelemetry variables and joins the service to SigNoz's network.
      </p>
    </>
  );
}

export default function GuideDialog({ guide }) {
  const closeDialog = useStore((s) => s.closeDialog);
  return (
    <Dialog title={guide === 'signoz' ? 'Add SigNoz' : 'Guide'} size="lg" onClose={closeDialog}>
      {guide === 'signoz' ? <SigNoz /> : null}
    </Dialog>
  );
}
