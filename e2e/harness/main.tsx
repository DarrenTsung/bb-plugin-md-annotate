import { createRoot } from "react-dom/client";
import { AnnotatedMarkdown } from "../../src/client/AnnotatedMarkdown";
import "../../src/client/app.css";

const root = createRoot(document.getElementById("root")!);
root.render(
  <AnnotatedMarkdown
    path="annotate-demo.md"
    source={{ kind: "workspace", threadId: "thr_demo", environmentId: null, projectId: "proj_demo" } as any}
  />,
);
