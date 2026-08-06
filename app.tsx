// bb-plugin-md-annotate — frontend entry.
//
// Registers a file opener for markdown files: a Google-Docs-style review
// surface (rendered doc with inline highlights, text-selection → comment/
// question popover, comment sidebar) backed by the server's annotation store.
// Comments route to a linked bb thread whose agent answers them through the
// annotations_* tools; replies flow back into the panel over realtime.
import { definePluginApp } from "@bb/plugin-sdk/app";
import { AnnotatedMarkdown } from "./src/client/AnnotatedMarkdown.js";
import "./src/client/app.css";

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "annotate",
    title: "Annotate",
    extensions: ["md", "mdx"],
    component: AnnotatedMarkdown,
  });
});
