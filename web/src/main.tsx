import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { loadServices } from "./services";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

function Fatal({ message }: { message: string }) {
  return (
    <main className="centered">
      <div className="notice-card">
        <h1>Can't start</h1>
        <p>{message}</p>
        <a className="button" href={window.location.pathname}>Try again</a>
      </div>
    </main>
  );
}

try {
  const services = await loadServices();
  await services.auth.init();
  root.render(<StrictMode><App services={services} /></StrictMode>);
} catch (error) {
  root.render(<Fatal message={error instanceof Error ? error.message : String(error)} />);
}
