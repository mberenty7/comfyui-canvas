import { useReactFlow } from '@xyflow/react';
import { useUI } from '../ui';
import { useCanvasStore } from '../store';
import { Icon } from '../icons';
import { imageDimensions } from '../nodeActions';
import { assetsApi, type Output } from '../assetsApi';
import { useDoc, notify, updateAssetMeta, reviewOutput, runOnServer } from '../sync';
import { navigate } from '../route';
import { AssetDetails, cancelRun } from './assetParts';

/** Put a generated output on the canvas as an Image node, next to the node that made it. */
async function placeOutput(o: Output, fallback: { x: number; y: number }) {
  const cs = useCanvasStore.getState();
  const gen = cs.nodes.find((n) => n.id === o.provenance.nodeId);
  const siblings = gen ? cs.edges.filter((e) => e.source === gen.id && !e.targetHandle).length : 0;
  const pos = gen ? { x: gen.position.x + 240, y: gen.position.y + siblings * 230 } : fallback;
  const { width, height } = await imageDimensions(o.url);
  const id = cs.addNode('image', { label: o.provenance.seed !== undefined ? `seed: ${o.provenance.seed}` : o.file, imageUrl: o.url, filename: o.file, comfyName: '', width, height, format: 'PNG' }, pos);
  if (gen) cs.addResultEdge(gen.id, id);
  notify('Added to the canvas', 'success');
}

/** Editor side panel: the open asset's details, runs and outputs. */
export function AssetDock() {
  const rf = useReactFlow();
  const doc = useDoc((s) => s.doc);
  const asset = useDoc((s) => s.asset);
  const runs = useDoc((s) => s.runs);
  const categories = useDoc((s) => s.categories);
  if (!doc || !asset) return null;
  const center = () => rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  return (
    <aside className="st-dock">
      <div className="st-dock-tabs">
        <button className="active">Asset</button>
        <span className="st-grow" />
        <button className="st-icon-btn" onClick={() => useUI.getState().toggleLibrary()} title="Hide panel">
          <Icon name="x" />
        </button>
      </div>
      <div className="st-dock-body">
        <AssetDetails
          asset={asset}
          categories={categories}
          runs={[...runs].reverse()}
          activeGraphId={doc.graphId}
          onUpdate={(patch) => void updateAssetMeta(patch)}
          onReview={(o, patch) => void reviewOutput(o, patch)}
          onOpenGraph={(gid) => navigate({ name: 'graph', pid: doc.projectId, aid: doc.assetId, gid })}
          onAddGraph={async (name) => {
            const g = await assetsApi.createGraph(doc.projectId, doc.assetId, name);
            navigate({ name: 'graph', pid: doc.projectId, aid: doc.assetId, gid: g.id });
          }}
          onRun={() => runOnServer()}
          onCancelRun={(rid) => void cancelRun(doc.projectId, doc.assetId, rid)}
          onPlace={(o) => void placeOutput(o, center())}
        />
      </div>
    </aside>
  );
}
