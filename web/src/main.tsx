import "@readysetcloud/ui/styles.css";
import "@readysetcloud/ui/fonts.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Container, ErrorState } from "@readysetcloud/ui";
import { App } from "./App";
import { loadServices } from "./services";

const root = createRoot(document.getElementById("root")!);

try {
  const services = await loadServices();
  root.render(<StrictMode><services.auth.Provider><App services={services} /></services.auth.Provider></StrictMode>);
} catch (error) {
  root.render(
    <Container className="py-16">
      <ErrorState heading="Can't start" message={error instanceof Error ? error.message : String(error)}
        action={{ label: "Try again", onClick: () => location.reload() }} />
    </Container>,
  );
}
