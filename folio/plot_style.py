"""Graph conventions from cmp-mp's vlassak_linear_spring notebook."""

REFERENCE = "#364b62"
MAIN = "#007969"
MATERIAL = "#dfd2c0"

# The cycle restarts on each panel. Default to the main style for a lone
# curve. Explicit styles below keep roles stable in either plotting order.
_extra = ["orange", "purple", "red", "brown", "pink", "gray", "olive", "cyan"]
_colors = [MAIN, REFERENCE] + [f"tab:{color}" for color in _extra]
_lines = ["-", "--"] + ["-"] * len(_extra)
PLOT_DEFAULTS = {
    "figure.facecolor": "white",
    "axes.facecolor": "white",
    "figure.constrained_layout.use": True,
    "lines.linewidth": 1.5,
    "axes.prop_cycle": f"cycler(color={_colors}, linestyle={_lines})",
    "axes.grid": True,
    "grid.alpha": 0.2,
    "legend.frameon": False,
}

# Also applies to graphs drawn as static SVG without the Python tool.
GRAPH_STYLE = f"""グラフは指定がなければ白地・標準書体。軸は簡潔な英語で単位は角括弧（例 Contact pressure [kPa]）。表題は条件や時刻を短く。
基準は {REFERENCE} の破線、主系列（単独も）は {MAIN} の実線、共に1.5 pt。全図で系列の色と線種を統一。
補助線は不透明度0.2、空間分布は横線のみ。材料の帯は {MATERIAL}、不透明度0.35、枠なし。比較可能なパネルは軸を共有し、共通ラベルは外側、枠なし凡例は上部中央に一つ。"""

MATPLOTLIB_GUIDE = f"""保存したコードだけでも書式を再現できるよう、Matplotlib の標準フォントで次を明記します。
plt.subplots(..., layout="constrained") を使い、比較可能な軸は sharex / sharey で共有します。
軸は英語（例 Position [µm]、Polishing time [s]）。描画順に頼らず、基準は color="{REFERENCE}", linestyle="--"、主系列（単独も）は color="{MAIN}", linestyle="-"、共に linewidth=1.5。追加系列は別の色を使います。
ax.grid(alpha=0.2) を設定し、空間分布では ax.grid(False, axis="x") で縦線を消します。材料の帯には ax.axvspan(..., color="{MATERIAL}", alpha=0.35, linewidth=0) を使います。
凡例は重複を除いて上部中央にまとめます（例 fig.legend(handles, labels, loc="outside upper center", ncols=2, frameon=False)）。図幅とラベルの長さに合わせて列数を調整し、必要なら複数行にします。"""
