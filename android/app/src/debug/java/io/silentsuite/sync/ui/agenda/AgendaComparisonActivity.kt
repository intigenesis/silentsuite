package io.silentsuite.sync.ui.agenda

import android.graphics.Color
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.silentsuite.sync.R as AppR
import org.json.JSONArray

/** Prepared occurrences only. This screen never opens an account or queries CalendarProvider. */
class AgendaComparisonActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val fixture = assets.open("agenda.json").bufferedReader().use { JSONArray(it.readText()) }
        val rows = List(fixture.length()) { index ->
            val item = fixture.getJSONObject(index)
            AgendaRow(
                item.getString("id"), item.getString("date"), item.getString("time"),
                item.getString("title"), Color.parseColor(item.getString("color"))
            )
        }
        val agenda = agendaView(
            this, rows,
            background = getColor(AppR.color.semantic_background),
            surface = getColor(AppR.color.semantic_surface),
            outline = getColor(AppR.color.semantic_outline),
            foreground = getColor(AppR.color.semantic_on_surface),
            secondary = getColor(AppR.color.semantic_on_surface_variant)
        )
        ViewCompat.setOnApplyWindowInsetsListener(agenda) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        setContentView(agenda)
    }
}
