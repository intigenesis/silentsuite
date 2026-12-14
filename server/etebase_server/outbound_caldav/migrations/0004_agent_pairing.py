import uuid

from django.db import migrations, models
from django.db.models import Q


def require_drained(apps, schema_editor):
    if apps.get_model("outbound_caldav", "Pairing").objects.exists():
        raise RuntimeError("Drain outstanding DAV pairings before downgrading")


class Migration(migrations.Migration):
    dependencies = [("outbound_caldav", "0003_collection_kinds")]

    operations = [
        migrations.CreateModel(
            name="Pairing",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("code_index", models.BinaryField(max_length=32, unique=True)),
                ("poll_index", models.BinaryField(max_length=32, unique=True)),
                ("salt", models.BinaryField(max_length=32)),
                ("code_verifier", models.BinaryField(max_length=32)),
                ("poll_verifier", models.BinaryField(max_length=32)),
                ("label", models.CharField(max_length=64)),
                ("access_level", models.CharField(max_length=10)),
                ("kinds", models.JSONField()),
                ("created_at", models.DateTimeField()),
                ("expires_at", models.DateTimeField(db_index=True)),
                ("next_poll_at", models.DateTimeField()),
                ("state", models.CharField(default="pending", max_length=9)),
                ("grant", models.OneToOneField(null=True, on_delete=models.CASCADE, to="outbound_caldav.grant")),
            ],
            options={
                "constraints": [
                    models.CheckConstraint(
                        condition=Q(state__in=("pending", "denied"), grant__isnull=True)
                        | Q(state__in=("preparing", "ready"), grant__isnull=False),
                        name="outbound_pairing_state",
                    )
                ]
            },
        ),
        migrations.RunPython(migrations.RunPython.noop, require_drained),
    ]
