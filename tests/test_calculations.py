"""The installed worker must enforce isolation even for arbitrary Python."""

import io
import os
import struct
import sys

from PIL import Image
import pytest

from folio import calculations as calc
from folio import storage as st

linux = pytest.mark.skipif(
    sys.platform != "linux" or os.geteuid() == 0, reason="requires unprivileged Linux"
)


@linux
def test_scientific_python_and_plot():
    code = """
import sympy as s
import numpy as np
from scipy.integrate import solve_ivp
import matplotlib.pyplot as plt

x = s.symbols("x")
print(s.integrate(x**2, (x, 0, 3)))
t = np.linspace(0, 2, 51)
y = solve_ivp(lambda t, y: -y, [0, 2], [1.0], t_eval=t, rtol=1e-9, atol=1e-12).y[0]
print(np.max(abs(y - np.exp(-t))))
curve, = plt.plot(t, y)
assert curve.get_color() == "#007969" and curve.get_linestyle() == "-"
plt.xlabel("Time (s)")
plt.ylabel("$y$")
plt.show()
"""
    ok, text, images = calc.execute(code)
    assert ok, text
    integral, error = text.splitlines()
    assert integral == "9" and float(error) < 1e-8
    (image,) = images
    with Image.open(io.BytesIO(image)) as plot:
        assert plot.format == "PNG" and plot.width > 400
        assert plot.convert("L").getextrema()[0] < 40


@linux
def test_plot_defaults_repeat_per_panel_and_allow_explicit_styles():
    ok, text, images = calc.execute("""
import matplotlib.pyplot as plt
from matplotlib.colors import to_hex

fig, axes = plt.subplots(1, 2, sharex=True, sharey=True)
assert fig.get_constrained_layout() and to_hex(fig.get_facecolor()) == "#ffffff"
for ax in axes:
    assert to_hex(ax.get_facecolor()) == "#ffffff"
    model, = ax.plot([0, 1], [1, 2], label="Model")
    reference, = ax.plot([0, 1], [2, 1], label="Reference")
    assert (to_hex(reference.get_color()), reference.get_linestyle()) == ("#364b62", "--")
    assert (to_hex(model.get_color()), model.get_linestyle()) == ("#007969", "-")
    assert reference.get_linewidth() == model.get_linewidth() == 1.5
    assert all(g.get_visible() and g.get_alpha() == 0.2
               for g in ax.get_xgridlines() + ax.get_ygridlines())
    extra, = ax.plot([0, 1], [1.5, 1.5])
    assert to_hex(extra.get_color()) not in {"#007969", "#364b62"}
axes[1].grid(False, axis="x")
assert not any(g.get_visible() for g in axes[1].get_xgridlines())
custom, = axes[0].plot([0, 1], [0, 1], color="red", ls=":", lw=3)
assert custom.get_color() == "red" and custom.get_linestyle() == ":" and custom.get_linewidth() == 3
legend = fig.legend(*axes[0].get_legend_handles_labels(), loc="outside upper center", ncols=2)
assert not legend.get_frame_on()
plt.show()
""")
    assert ok, text
    (image,) = images
    with Image.open(io.BytesIO(image)) as plot:
        colors = plot.convert("RGB").getcolors(maxcolors=plot.width * plot.height)
        palette = {color for count, color in colors if count > 100}
        assert {(54, 75, 98), (0, 121, 105)} <= palette


@linux
def test_no_host_files_environment_network_or_subprocess(tmp_path, monkeypatch):
    secret = tmp_path / "secret"
    secret.write_text("fixture")
    monkeypatch.setenv("FOLIO_API_KEY", "no-leak")
    code = f"""
import os, socket, subprocess
assert "FOLIO_API_KEY" not in os.environ
target = {str(secret)!r}
for attempt in [
    lambda: open(target),
    lambda: open(target, 'w'),
    lambda: open({str(st.ROOT / "folio" / "app.py")!r}),
    lambda: open('/proc/self/environ'),
    lambda: os.listdir({str(st.ROOT)!r}),
    lambda: os.chmod(target, 0o700),
    lambda: os.truncate(target, 0),
    lambda: open('new', 'w'),
    lambda: socket.socket(),
    lambda: subprocess.run(['true']),
]:
    try:
        attempt()
    except PermissionError:
        continue
    raise AssertionError('unauthorized operation succeeded')
print("denied")
"""
    ok, text, images = calc.execute(code)
    assert ok and text.strip() == "denied" and not images, text
    assert secret.read_text() == "fixture"


@linux
def test_worker_isolation_failure_and_timeout(tmp_path, monkeypatch):
    # Simulate a host without the required kernel feature in a private copy.
    path = tmp_path / "worker.py"
    path.write_text(
        calc.WORKER.read_text().replace("def isolate():", "def isolate():\n    raise OSError")
    )
    monkeypatch.setattr(calc, "WORKER", path)
    assert calc.execute("print('should not run')") == (False, calc.UNAVAILABLE, [])
    monkeypatch.setattr(calc, "TIMEOUT", 0.001)
    ok, output, plots = calc.execute("print('should not run')")
    assert not ok and not plots and "計算時間" in output


def test_no_untrusted_plot_files_or_invalid_python_calls(monkeypatch):
    for data in (b"junk", struct.pack("!II", 2**32 - 1, 1), struct.pack("!II", 2, 2) + b"x"):
        with pytest.raises(ValueError):
            calc.encode_plots(io.BytesIO(data))
    plan = {}
    tools = calc.AnalysisTools(plan)
    for name, args in (
        ("unknown", {}),
        ("run_python", {"code": "pass", "cwd": "/"}),
        ("run_python", {"code": 1}),
        ("run_python", {"code": "a" * 20001}),
        ("read_pages", {"start": 1, "end": 1, "image": False, "layout": False}),
    ):
        assert not tools.call(name, args)["success"]
    assert not plan["calculations"]
    monkeypatch.setattr(calc, "execute", lambda code: (True, "result", [b"mock"]))
    for _ in range(5):
        result = tools.call("run_python", {"code": "print(2)"})
        assert result["success"] and len(result["contentItems"]) == 1
    assert not tools.call("run_python", {"code": "print(3)"})["success"]
    assert len(plan["calculations"]) == len(plan["_plots"]) == 5
