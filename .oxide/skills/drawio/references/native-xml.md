# Native draw.io XML

For a new one-page file, an uncompressed `mxGraphModel` works without a converter. For an existing multipage file, keep its `mxfile` wrapper, page IDs, ordering and unaffected page data. Decode a compressed page with a compatible library or editor before editing its cell graph.

```xml
<mxGraphModel adaptiveColors="auto">
  <root>
    <mxCell id="0"/>
    <mxCell id="1" parent="0"/>
    <mxCell id="queue" value="Queue" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
      <mxGeometry x="40" y="40" width="120" height="50" as="geometry"/>
    </mxCell>
    <mxCell id="worker" value="Worker" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
      <mxGeometry x="240" y="40" width="120" height="50" as="geometry"/>
    </mxCell>
    <mxCell id="dequeue" value="dispatches" style="edgeStyle=orthogonalEdgeStyle;endArrow=block;" edge="1" parent="1" source="queue" target="worker">
      <mxGeometry relative="1" as="geometry"/>
    </mxCell>
  </root>
</mxGraphModel>
```

- Give cells unique IDs per model. Use an XML writer to escape attributes and preserve text such as `R&amp;D`. Keep user-provided labels literal unless formatting was requested.
- Position child cells in their container's coordinate system. Assign each edge to the nearest common layer or container of its endpoints and give edges relative geometry. Preserve the parent relationships of unchanged cells.
- Use basic shapes offline. For requested brand icons, batch lookups via `node scripts/find-shapes.js "aws4 lambda" "github"` from the skill folder (Node.js 18+ and network). Send only public shape names and use a returned style. The upstream [XML essentials](https://raw.githubusercontent.com/jgraph/drawio-mcp/main/shared/xml-essentials.md) and [full reference](https://raw.githubusercontent.com/jgraph/drawio-mcp/main/shared/xml-reference.md) cover advanced styles and metadata.

Parse the result as XML. For each editable page, check root layers, unique IDs and parent/connector references. Fix invalid cells at the source and verify again. Use a compatible draw.io renderer when available to check that the edges connect as intended and labels fit.

Adapted from the Apache-2.0 [draw.io Codex skill](https://github.com/jgraph/drawio-mcp/tree/main/plugins/codex/drawio/skills/drawio). See [LICENSE](../LICENSE).
